import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb } from '@server/db/client';
import { auditLogs, blockMembers, mediaAssets, posts, sessions, users } from '@server/db/schema';
import { assertProductionStartupReady, parseEnv, StartupEnvError } from '@server/env';
import { MemoryKvStore } from '@server/services/cache-kv';
import { hashPasswordLegacyPbkdf2, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import {
  CHAT_ROOM_IDS,
  CHAT_ROOMS,
  DEFAULT_CHAT_ROOM_ID,
} from '@shared/constants';
import { chatRoomIdSchema } from '@shared/schemas/chat';
import {
  BLOCK_PERM,
  DEFAULT_USER_PERMISSIONS,
  MODERATOR_PERMISSIONS,
  PERM,
  canAdminCap,
} from '@shared/permissions';

const ORIGIN = 'https://wall.school.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';
const WEBHOOK_URL = 'https://hooks.school.test/admin-alert';

const WEBP_BYTES = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  0x01, 0x02, 0x03, 0x04,
]);
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01,
]);

interface Envelope<T = Record<string, unknown>> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: unknown };
}

function extractSessionCookie(res: Response): string {
  const sc = res.headers.get('set-cookie') || '';
  const m = /cardien_session=([^;]+)/.exec(sc);
  if (!m) throw new Error(`Missing cardien_session cookie in Set-Cookie: ${sc}`);
  return `cardien_session=${m[1]}`;
}

async function createTestHarness(envOverrides: Record<string, string | number | boolean> = {}) {
  const dbHandle = await createPgliteDb({ applySchema: true });
  let clockMs = Date.now();
  const kv = new MemoryKvStore({ now: () => clockMs });
  const storage = new MemoryStorageService({ publicCdnOrigin: 'https://img.school.test' });
  const webhookCalls: Array<{ url: string; body: string }> = [];
  const broadcastCalls: Array<{ roomId: string; event: string; payload: Record<string, unknown> }> = [];
  const smsCodes = new Map<string, string>();

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    webhookCalls.push({ url, body: String(init?.body ?? '') });
    return new Response(JSON.stringify({ errcode: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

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
    fetchFn,
    realtimeBroadcast: async (roomId, event, payload) => {
      broadcastCalls.push({ roomId, event, payload });
    },
    env: {
      NODE_ENV: 'production',
      SETUP_TOKEN,
      SITE_ORIGIN: ORIGIN,
      IMG_CDN_ORIGIN: 'https://img.school.test',
      ADMIN_WEBHOOK_URL: WEBHOOK_URL,
      IP_RATE_LIMIT: 500,
      ...envOverrides,
    },
  });

  async function req(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      rawBody?: string;
      cookie?: string;
      ip?: string;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const method = opts.method ?? (opts.body !== undefined || opts.rawBody !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = {
      'EO-Connecting-IP': opts.ip ?? '203.0.113.10',
    };
    if (method !== 'GET' && method !== 'HEAD') {
      headers['Origin'] = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      if (opts.rawBody === undefined) {
        headers['Content-Type'] = 'application/json';
      }
    }
    if (opts.cookie) headers['Cookie'] = opts.cookie;
    Object.assign(headers, opts.headers ?? {});

    const body =
      opts.rawBody !== undefined
        ? opts.rawBody
        : opts.body !== undefined
          ? JSON.stringify(opts.body)
          : undefined;

    return app.request(`${ORIGIN}${path}`, { method, headers, body });
  }

  async function json<T = Record<string, unknown>>(
    path: string,
    opts?: Parameters<typeof req>[1],
  ): Promise<{ status: number; res: Response; body: Envelope<T> }> {
    const res = await req(path, opts);
    const body = (await res.json()) as Envelope<T>;
    return { status: res.status, res, body };
  }

  async function sendPhoneCode(phone: string, ip = '203.0.113.10'): Promise<string> {
    const result = await json('/api/auth/sms/send', { body: { phone }, ip });
    if (result.status !== 200) {
      throw new Error(`Failed to send test SMS: ${result.status} ${JSON.stringify(result.body)}`);
    }
    const code = smsCodes.get(phone);
    if (!code) throw new Error(`Missing test SMS code for ${phone}`);
    return code;
  }

  return {
    dbHandle,
    db: dbHandle.db,
    kv,
    storage,
    app,
    webhookCalls,
    broadcastCalls,
    req,
    json,
    sendPhoneCode,
    advanceMs: (delta: number) => {
      clockMs += delta;
    },
    close: () => dbHandle.close(),
  };
}

describe('P0-4: production startup fail-fast & setup lifecycle', () => {
  it('flags missing SETUP_TOKEN in production, blocks tokenless setup & pre-setup register', async () => {
    const prodNoTok = parseEnv({ NODE_ENV: 'production', SITE_ORIGIN: ORIGIN });
    expect(() => assertProductionStartupReady(prodNoTok, { initialized: false, hasSuperAdmin: false })).toThrow(
      StartupEnvError,
    );

    const h = await createTestHarness({ SETUP_TOKEN: '' });
    try {
      const st = await h.json<{ initialized: boolean; setupTokenMissing: boolean; guidance?: string }>('/api/setup/status');
      expect(st.status).toBe(200);
      expect(st.body.data?.initialized).toBe(false);
      expect(st.body.data?.setupTokenMissing).toBe(true);
      expect(st.body.data?.guidance).toContain('SETUP_TOKEN');

      // Pre-setup registration must be blocked (403 NOT_INITIALIZED)
      const reg = await h.json('/api/auth/register', {
        body: {
          username: '20260001',
          nickname: '抢注者',
          phone: '13820260001',
          smsCode: '123456',
          password: 'Password123!',
          inviteCode: 'ANYCODE1',
        },
      });
      expect(reg.status).toBe(403);
      expect(reg.body.error?.code).toBe('NOT_INITIALIZED');

      // Tokenless setup in production is rejected 403 SETUP_TOKEN_REQUIRED even with spoofed loopback IP
      const init = await h.json('/api/setup/initialize', {
        ip: '127.0.0.1',
        headers: { 'x-cardien-client-ip': '127.0.0.1', 'x-forwarded-for': '127.0.0.1' },
        body: { preset: 'legacy', adminUsername: 'admin2024', adminPassword: 'AdminPwd123!' },
      });
      expect(init.status).toBe(403);
      expect(init.body.error?.code).toBe('SETUP_TOKEN_REQUIRED');
    } finally {
      await h.close();
    }
  });

  it('initializes with valid x-setup-token and rejects second initialization (409)', async () => {
    const h = await createTestHarness();
    try {
      const badTok = await h.json('/api/setup/initialize', {
        headers: { 'x-setup-token': 'wrong-token' },
        body: { preset: 'legacy', adminUsername: 'admin2024', adminPassword: 'AdminPwd123!' },
      });
      expect(badTok.status).toBe(403);

      const okInit = await h.json<{ initialized: boolean }>('/api/setup/initialize', {
        headers: { 'x-setup-token': SETUP_TOKEN },
        body: {
          siteName: '三初校园墙 v2',
          preset: 'legacy',
          adminUsername: 'admin2024',
          adminPassword: 'AdminPwd123!',
          loginWall: 'none',
        },
      });
      expect(okInit.status).toBe(200);
      expect(okInit.body.data?.initialized).toBe(true);

      const again = await h.json('/api/setup/initialize', {
        headers: { 'x-setup-token': SETUP_TOKEN },
        body: { preset: 'legacy', adminUsername: 'admin2024b', adminPassword: 'AdminPwd123!' },
      });
      expect(again.status).toBe(409);
      expect(again.body.error?.code).toBe('ALREADY_INITIALIZED');
    } finally {
      await h.close();
    }
  });
});

describe('Full-stack PGlite API Security & Functional Regression Suite', () => {
  let h: Awaited<ReturnType<typeof createTestHarness>>;
  let adminCookie = '';
  let aliceCookie = '';
  let aliceId = '';
  let bobCookie = '';
  let bobId = '';
  let charlieCookie = '';
  let charlieId = '';
  let daveCookie = '';

  beforeAll(async () => {
    h = await createTestHarness();

    // 1. Setup site
    const init = await h.json('/api/setup/initialize', {
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        siteName: '三初测试墙',
        preset: 'legacy',
        adminUsername: 'admin2024',
        adminPassword: 'SupAdmin123!',
        loginWall: 'none',
      },
    });
    expect(init.status).toBe(200);

    // 2. Login super_admin
    const adminLogin = await h.json<{ user: { id: string } }>('/api/auth/login', {
      body: { account: 'admin2024', password: 'SupAdmin123!' },
    });
    expect(adminLogin.status).toBe(200);
    adminCookie = extractSessionCookie(adminLogin.res);
    expect(adminLogin.body.data!.user.id).toBeTruthy();

    // 3. Switch moderation mode to 'normal' for deterministic baseline tests (we also test strict_anon/lockdown explicitly)
    const cfg = await h.json('/api/admin/config', {
      method: 'PUT',
      cookie: adminCookie,
      body: { moderationMode: 'normal', loginWall: 'none' },
    });
    expect(cfg.status).toBe(200);

    // 3b. 站点不再预置板块：站长自行创建公开板块
    const pubBlock = await h.json<{ id: string; slug: string }>('/api/admin/blocks', {
      cookie: adminCookie,
      body: { slug: 'discussion', name: '讨论', description: '', isAnonymous: false, isPrivate: false, sortOrder: 1 },
    });
    expect(pubBlock.status).toBe(200);

    // 4. Create an admin invite code & register Alice, Bob, Charlie, Dave
    const invRes = await h.json<{ invite: { code: string } }>('/api/auth/invites', {
      cookie: adminCookie,
      body: { maxUses: 10, note: 'integration-seed' },
    });
    expect(invRes.status).toBe(200);
    const seedInviteCode = invRes.body.data!.invite.code;

    const registerUser = async (account: string, nickname: string, ip: string) => {
      const phone = `138${account.replace(/\D/g, '').padStart(8, '0').slice(-8)}`;
      const smsCode = await h.sendPhoneCode(phone, ip);
      const r = await h.json<{ user: { id: string } }>('/api/auth/register', {
        ip,
        body: {
          username: account,
          nickname,
          phone,
          smsCode,
          password: 'UserPass123!',
          inviteCode: seedInviteCode,
        },
      });
      expect(r.status).toBe(200);
      return { id: r.body.data!.user.id, cookie: extractSessionCookie(r.res) };
    };

    ({ id: aliceId, cookie: aliceCookie } = await registerUser('20260101', '爱丽丝', '203.0.113.21'));
    ({ id: bobId, cookie: bobCookie } = await registerUser('20260102', '鲍勃', '203.0.113.22'));
    ({ id: charlieId, cookie: charlieCookie } = await registerUser('20260103', '查理', '203.0.113.23'));
    ({ cookie: daveCookie } = await registerUser('20260104', '戴夫', '203.0.113.24'));
  }, 60_000);

  afterAll(async () => {
    await h?.close();
  });

  describe('Auth: legacy PBKDF2 seamless upgrade, CTE session pruning > 5 (P0-2), duplicate cookie & password rotation', () => {
    it('upgrades legacy v1 pbkdf2$ hash to scrypt$ transparently on login', async () => {
      const legacyHash = await hashPasswordLegacyPbkdf2('OldV1Pass999!');
      const legacyUid = 'u_legacy_v1';
      await h.db.insert(users).values({
        id: legacyUid,
        username: '20230099',
        name: '老学长',
        passwordHash: legacyHash,
        role: 'user',
        level: 2,
        exp: 80,
        permissions: DEFAULT_USER_PERMISSIONS,
        isBanned: false,
      });

      const login = await h.json<{ user: { id: string } }>('/api/auth/login', {
        ip: '203.0.113.30',
        body: { account: '20230099', password: 'OldV1Pass999!' },
      });
      expect(login.status).toBe(200);
      expect(login.body.data?.user.id).toBe(legacyUid);

      const updated = (await h.db.select().from(users).where(eq(users.id, legacyUid)))[0];
      expect(updated?.passwordHash.startsWith('scrypt$16384$8$1$')).toBe(true);

      // Subsequent login with upgraded scrypt hash still succeeds
      const login2 = await h.json('/api/auth/login', {
        ip: '203.0.113.30',
        body: { account: '20230099', password: 'OldV1Pass999!' },
      });
      expect(login2.status).toBe(200);
    });

    it('prunes sessions atomically via PG CTE to max 5 per user (P0-2) and stores only SHA-256 hashes', async () => {
      const cookies: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        h.advanceMs(1000);
        const r = await h.json('/api/auth/login', {
          ip: '203.0.113.31',
          body: { account: '20260101', password: 'UserPass123!' },
        });
        expect(r.status).toBe(200);
        cookies.push(extractSessionCookie(r.res));
      }

      const active = await h.db.select().from(sessions).where(eq(sessions.userId, aliceId));
      expect(active).toHaveLength(5);

      // Plaintext token must NEVER be stored; only SHA-256 hex
      const latestRaw = cookies[6]!.split('=')[1]!;
      expect(active.some((s) => s.tokenHash === latestRaw)).toBe(false);
      expect(active.some((s) => s.tokenHash === sha256Hex(latestRaw))).toBe(true);

      // Oldest 2 cookies were evicted
      const oldCheck = await h.json<{ user: unknown }>('/api/auth/get-session', { cookie: cookies[0]! });
      expect(oldCheck.body.data?.user).toBeNull();

      // Newest cookie works (also update aliceCookie so subsequent tests use live session)
      aliceCookie = cookies[6]!;
      const newCheck = await h.json<{ user: { id: string } }>('/api/auth/get-session', { cookie: aliceCookie });
      expect(newCheck.body.data?.user?.id).toBe(aliceId);

      // Duplicate Cookie header injection rejected
      const dupCookie = await h.json<{ user: unknown }>('/api/auth/get-session', {
        cookie: `${aliceCookie}; cardien_session=evil_fixed_token`,
      });
      expect(dupCookie.body.data?.user).toBeNull();
    });

    it('sets HttpOnly; Secure; SameSite=Lax on production Set-Cookie', async () => {
      const r = await h.req('/api/auth/login', {
        ip: '203.0.113.32',
        body: { account: '20260102', password: 'UserPass123!' },
      });
      expect(r.status).toBe(200);
      const sc = r.headers.get('set-cookie') || '';
      expect(sc).toContain('HttpOnly');
      expect(sc).toContain('SameSite=Lax');
      expect(sc).toContain('Secure');
      bobCookie = extractSessionCookie(r);
    });
  });

  describe('P1-4: anti-lockout scoped strictly to (account + IP)', () => {
    it('5+ wrong passwords lock only (account + attacker IP); victim IP & correct password still succeed', async () => {
      const attackerIp = '198.51.100.66';
      const victimIp = '198.51.100.77';

      for (let i = 0; i < 5; i += 1) {
        const failRes = await h.json('/api/auth/login', {
          ip: attackerIp,
          body: { account: '20260103', password: 'WrongPassword!' },
        });
        expect(failRes.status).toBe(401);
      }

      // 6th wrong password from attacker IP -> 429 RATE_LIMITED with Retry-After
      const locked = await h.json('/api/auth/login', {
        ip: attackerIp,
        body: { account: '20260103', password: 'WrongPassword!' },
      });
      expect(locked.status).toBe(429);
      expect(locked.body.error?.code).toBe('RATE_LIMITED');
      expect(Number(locked.res.headers.get('retry-after'))).toBeGreaterThan(0);

      // Victim from another IP is NOT locked out!
      const victimLogin = await h.json('/api/auth/login', {
        ip: victimIp,
        body: { account: '20260103', password: 'UserPass123!' },
      });
      expect(victimLogin.status).toBe(200);
      charlieCookie = extractSessionCookie(victimLogin.res);

      // AUD-022: Immediate burst retry during lockout is rate-limited (1/min), then after 61s
      // (while lockout is still active) entering the CORRECT password clears lock & succeeds
      const burstBlocked = await h.json('/api/auth/login', {
        ip: attackerIp,
        body: { account: '20260103', password: 'UserPass123!' },
      });
      expect(burstBlocked.status).toBe(429);

      h.advanceMs(61_000);
      const clearOnCorrect = await h.json('/api/auth/login', {
        ip: attackerIp,
        body: { account: '20260103', password: 'UserPass123!' },
      });
      expect(clearOnCorrect.status).toBe(200);

      // After clearing, a single wrong attempt returns 401 (not 429)
      const afterClear = await h.json('/api/auth/login', {
        ip: attackerIp,
        body: { account: '20260103', password: 'WrongPassword!' },
      });
      expect(afterClear.status).toBe(401);
    });
  });

  describe('P1-5 + CSRF + Content-Type gate', () => {
    it('ignores spoofed IP headers and trusts only EO-Connecting-IP', async () => {
      // Rate limit probe on a dedicated tight-limit app
      const tight = await createTestHarness({ IP_RATE_LIMIT: 2 });
      try {
        const realIp = '203.0.113.99';
        const r1 = await tight.req('/api/health', { ip: realIp, headers: { 'x-forwarded-for': '1.1.1.1' } });
        const r2 = await tight.req('/api/health', { ip: realIp, headers: { 'x-forwarded-for': '2.2.2.2', 'x-cardien-client-ip': '127.0.0.1' } });
        const r3 = await tight.req('/api/health', { ip: realIp, headers: { 'x-real-ip': '3.3.3.3', 'cf-connecting-ip': '4.4.4.4' } });
        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        expect(r3.status).toBe(429);
      } finally {
        await tight.close();
      }
    });

    it('rejects Sec-Fetch-Site: cross-site (403) and non-JSON POST (415)', async () => {
      const csrf = await h.json('/api/post', {
        cookie: aliceCookie,
        headers: { 'Sec-Fetch-Site': 'cross-site' },
        body: { title: 'x', content: 'y' },
      });
      expect(csrf.status).toBe(403);
      expect(csrf.body.error?.code).toBe('CSRF_REJECTED');

      const formPost = await h.json('/api/post', {
        cookie: aliceCookie,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        rawBody: 'title=a&content=b',
      });
      expect(formPost.status).toBe(415);
      expect(formPost.body.error?.code).toBe('UNSUPPORTED_MEDIA_TYPE');
    });
  });

  describe('P1-2 & P1-9: atomic EXP on post, comment, checkin + forbidden word non-leak', () => {
    it('awards exact single EXP for post (+10), comment (+5), checkin (+15) and rejects duplicate checkin', async () => {
      const before = (await h.db.select().from(users).where(eq(users.id, aliceId)))[0]!;
      const startExp = before.exp;

      // Create post (+10 EXP)
      const postRes = await h.json<{ id: string; expAwarded: number }>('/api/post', {
        cookie: aliceCookie,
        body: { block: 'discussion', title: '校园跑步打卡 100% 坚持', content: '今天跑了 a_b 公里，超棒！' },
      });
      expect(postRes.status).toBe(200);
      expect(postRes.body.data?.expAwarded).toBe(10);
      const postId = postRes.body.data!.id;

      // Comment on post (+5 EXP)
      const cmtRes = await h.json<{ id: string }>('/api/post/comments', {
        cookie: aliceCookie,
        body: { postId, content: '自己给自己加油！' },
      });
      expect(cmtRes.status).toBe(200);

      // Daily checkin (+15 EXP on day 1)
      const chk1 = await h.json<{ expAwarded: number; streak: number; exp: number }>('/api/checkin', {
        method: 'POST',
        cookie: aliceCookie,
        body: {},
      });
      expect(chk1.status).toBe(200);
      expect(chk1.body.data?.expAwarded).toBe(15);
      expect(chk1.body.data?.streak).toBe(1);

      // Duplicate checkin same day -> 409 ALREADY_CHECKED_IN
      const chk2 = await h.json('/api/checkin', { method: 'POST', cookie: aliceCookie, body: {} });
      expect(chk2.status).toBe(409);
      expect(chk2.body.error?.code).toBe('ALREADY_CHECKED_IN');

      // Exact single EXP sum: +10 +5 +15 = +30 (NOT doubled!)
      const after = (await h.db.select().from(users).where(eq(users.id, aliceId)))[0]!;
      expect(after.exp).toBe(startExp + 30);
    });

    it('blocks forbidden words on POST /api/post without leaking the matched word to users', async () => {
      const secretWord = '超级隐秘违禁词xyz';
      const addWord = await h.json('/api/admin/forbidden-words', {
        cookie: adminCookie,
        body: { words: [secretWord], category: 'spam', action: 'block' },
      });
      expect(addWord.status).toBe(200);

      const blocked = await h.json('/api/post', {
        cookie: aliceCookie,
        body: { block: 'discussion', title: '测试标题', content: `这里包含了${secretWord}哦` },
      });
      expect(blocked.status).toBe(400);
      expect(blocked.body.error?.code).toBe('CONTENT_BLOCKED');
      expect(JSON.stringify(blocked.body)).not.toContain(secretWord);
    });
  });

  describe('P1-1 & P1-3: search wildcard escaping (%, _, !)', () => {
    it('escapes % and _ in GET /api/search and GET /api/admin/users', async () => {
      // Seed another post without '%' or '_'
      const other = await h.json<{ id: string }>('/api/post', {
        cookie: bobCookie,
        body: { block: 'discussion', title: '普通食堂评价', content: '红烧肉 1000 分，axb 好吃' },
      });
      expect(other.status).toBe(200);

      const pct = await h.json<{ items: Array<{ title: string }> }>('/api/search?q=100%25');
      expect(pct.status).toBe(200);
      expect(pct.body.data?.items.length).toBe(1);
      expect(pct.body.data?.items[0]?.title).toContain('100%');

      const under = await h.json<{ items: Array<{ content: string }> }>('/api/search?q=a_b');
      expect(under.status).toBe(200);
      expect(under.body.data?.items.length).toBe(1);
      expect(under.body.data?.items[0]?.content).toContain('a_b');

      // Admin user search with '%' and '_' should not return all users (P1-1)
      const adminSearchPct = await h.json<{ items: unknown[] }>('/api/admin/users?q=%25', {
        cookie: adminCookie,
      });
      expect(adminSearchPct.status).toBe(200);
      expect(adminSearchPct.body.data?.items).toEqual([]);
    });
  });

  describe('Visibility isolation (private block, private post, selected post — zero IDOR)', () => {
    it('strictly isolates private block, private post, selected post, and their comments/reports', async () => {
      // 1. Admin creates a private block and adds ONLY Alice (VIEW + POST)
      const blk = await h.json<{ id: string; slug: string }>('/api/admin/blocks', {
        cookie: adminCookie,
        body: { slug: 'secret-club', name: '秘密社团', description: '内部交流', isPrivate: true, isAnonymous: false },
      });
      expect(blk.status).toBe(200);
      const privBlockId = blk.body.data!.id;

      await h.db.insert(blockMembers).values({
        blockId: privBlockId,
        userId: aliceId,
        permissions: BLOCK_PERM.VIEW | BLOCK_PERM.POST,
      });

      // Bob cannot see private block in list or detail, nor post to it
      const bobList = await h.json<{ blocks: Array<{ id: string }> }>('/api/block/list', { cookie: bobCookie });
      expect(bobList.body.data?.blocks.some((b) => b.id === privBlockId)).toBe(false);
      expect((await h.json('/api/block?slug=secret-club', { cookie: bobCookie })).status).toBe(404);
      expect(
        (await h.json('/api/post', {
          cookie: bobCookie,
          body: { block: 'secret-club', title: '闯入', content: '不应该成功' },
        })).status,
      ).toBe(400);

      // Alice posts in private block
      const privBlkPost = await h.json<{ id: string }>('/api/post', {
        cookie: aliceCookie,
        body: { block: 'secret-club', title: '社团机密议程', content: '秘密关键词SECRET_BLK_99' },
      });
      expect(privBlkPost.status).toBe(200);
      const privBlkPostId = privBlkPost.body.data!.id;

      // Bob gets 404 on detail, comments, like, bookmark, report, and search omits it
      expect((await h.json(`/api/post?id=${privBlkPostId}`, { cookie: bobCookie })).status).toBe(404);
      expect((await h.json(`/api/post/comments?postId=${privBlkPostId}`, { cookie: bobCookie })).status).toBe(404);
      expect((await h.json('/api/like', { cookie: bobCookie, body: { id: privBlkPostId } })).status).toBe(404);
      expect((await h.json('/api/bookmark', { cookie: bobCookie, body: { id: privBlkPostId } })).status).toBe(404);
      expect(
        (await h.json('/api/report', {
          cookie: bobCookie,
          body: { targetType: 'post', targetId: privBlkPostId, reasonCode: 'spam' },
        })).status,
      ).toBe(404);
      const bobSearch = await h.json<{ items: unknown[] }>('/api/search?q=SECRET_BLK_99', { cookie: bobCookie });
      expect(bobSearch.body.data?.items).toEqual([]);

      // 2. Alice creates a `private` (self-only) post + comments on it
      const selfPost = await h.json<{ id: string }>('/api/post', {
        cookie: aliceCookie,
        body: { block: 'discussion', title: '个人日记', content: 'PRIVATE_DIARY_XYZ', visibility: 'private' },
      });
      expect(selfPost.status).toBe(200);
      const selfPostId = selfPost.body.data!.id;

      const selfCmt = await h.json<{ id: string }>('/api/post/comments', {
        cookie: aliceCookie,
        body: { postId: selfPostId, content: '私密备忘评论' },
      });
      expect(selfCmt.status).toBe(200);
      const selfCmtId = selfCmt.body.data!.id;

      expect((await h.json(`/api/post?id=${selfPostId}`, { cookie: aliceCookie })).status).toBe(200);
      expect((await h.json(`/api/post?id=${selfPostId}`, { cookie: bobCookie })).status).toBe(404);
      expect((await h.json(`/api/post?id=${selfPostId}`, { cookie: adminCookie })).status).toBe(404);
      // Unauthorized user MUST NOT be able to report a comment belonging to a private post!
      expect(
        (await h.json('/api/report', {
          cookie: bobCookie,
          body: { targetType: 'comment', targetId: selfCmtId, reasonCode: 'spam' },
        })).status,
      ).toBe(404);

      // 3. Alice creates a `selected` post allowing ONLY Bob
      const selPost = await h.json<{ id: string }>('/api/post', {
        cookie: aliceCookie,
        body: {
          block: 'discussion',
          title: '仅鲍勃可见',
          content: 'SELECTED_ONLY_BOB',
          visibility: 'selected',
          allowedUserIds: [bobId],
        },
      });
      expect(selPost.status).toBe(200);
      const selPostId = selPost.body.data!.id;

      expect((await h.json(`/api/post?id=${selPostId}`, { cookie: aliceCookie })).status).toBe(200);
      expect((await h.json(`/api/post?id=${selPostId}`, { cookie: bobCookie })).status).toBe(200);
      // Charlie gets 404 (not 403 -> no ID enumeration)
      expect((await h.json(`/api/post?id=${selPostId}`, { cookie: charlieCookie })).status).toBe(404);
    });
  });

  describe('3-tier login wall (none / soft / hard + P1-12 soft param whitelist)', () => {
    it('enforces none, soft (GET+HEAD param whitelist), and hard walls accurately', async () => {
      const pub = await h.json<{ id: string }>('/api/post', {
        cookie: aliceCookie,
        body: { block: 'discussion', title: '登录墙测试公开帖', content: '公开可见内容' },
      });
      expect(pub.status).toBe(200);
      const pubId = pub.body.data!.id;

      // --- SOFT wall ---
      await h.json('/api/admin/config', { method: 'PUT', cookie: adminCookie, body: { loginWall: 'soft' } });

      // Blocked for guest under soft wall: recommend, search, post list, chat history pagination (P1-12)
      expect((await h.json('/api/recommend')).status).toBe(401);
      expect((await h.json('/api/search?q=test')).status).toBe(401);
      expect((await h.json('/api/post')).status).toBe(401);
      expect((await h.json('/api/chat/messages?room=public&before=2026-01-01T00:00:00Z')).status).toBe(401);
      expect((await h.json('/api/chat/messages?room=public&unknownParam=1')).status).toBe(401);

      // Allowed for guest under soft wall (GET & HEAD)
      expect((await h.json(`/api/post?id=${pubId}`)).status).toBe(200);
      expect((await h.req(`/api/post?id=${pubId}`, { method: 'HEAD' })).status).toBe(200);
      expect((await h.json('/api/chat/rooms')).status).toBe(200);
      expect((await h.json('/api/chat/messages?room=public&limit=10')).status).toBe(200);
      expect((await h.json('/api/block?slug=discussion')).status).toBe(200);

      // Logged-in user still accesses recommend under soft wall
      expect((await h.json('/api/recommend', { cookie: bobCookie })).status).toBe(200);

      // --- HARD wall ---
      await h.json('/api/admin/config', { method: 'PUT', cookie: adminCookie, body: { loginWall: 'hard' } });

      // Even single post & chat rooms are blocked for guest under hard wall
      const hardPost = await h.json(`/api/post?id=${pubId}`);
      expect(hardPost.status).toBe(401);
      expect(hardPost.body.error?.code).toBe('LOGIN_WALL_REQUIRED');
      expect((await h.json('/api/chat/rooms')).status).toBe(401);

      // Always-allowed whitelist still works
      expect((await h.json('/api/health')).status).toBe(200);
      expect((await h.json('/api/config')).status).toBe(200);
      expect((await h.req('/api/bootstrap')).status).toBe(200);
      expect((await h.json('/api/permissions/me')).status).toBe(200);

      // Logged-in user passes hard wall
      expect((await h.json(`/api/post?id=${pubId}`, { cookie: bobCookie })).status).toBe(200);

      // Restore 'none'
      await h.json('/api/admin/config', { method: 'PUT', cookie: adminCookie, body: { loginWall: 'none' } });
    });
  });

  describe('Layer 4: 3 distinct non-banned reports auto-fold + admin webhook trigger', () => {
    it('deduplicates per user, auto-folds on 3rd distinct user, and fires admin webhook', async () => {
      const target = await h.json<{ id: string }>('/api/post', {
        cookie: aliceCookie,
        body: { block: 'discussion', title: '将被举报折叠的帖子', content: '争议内容测试' },
      });
      const postId = target.body.data!.id;
      const beforeHooks = h.webhookCalls.length;

      // Reporter 1: Bob
      const r1 = await h.json<{ reportCount: number; autoFolded: boolean }>('/api/report', {
        cookie: bobCookie,
        body: { targetType: 'post', targetId: postId, reasonCode: 'spam', detail: '疑似广告' },
      });
      expect(r1.status).toBe(200);
      expect(r1.body.data?.reportCount).toBe(1);
      expect(r1.body.data?.autoFolded).toBe(false);

      // Duplicate by Bob -> 409 ALREADY_REPORTED
      const dup = await h.json('/api/report', {
        cookie: bobCookie,
        body: { targetType: 'post', targetId: postId, reasonCode: 'abuse' },
      });
      expect(dup.status).toBe(409);
      expect(dup.body.error?.code).toBe('ALREADY_REPORTED');

      // Reporter 2: Charlie -> still not folded
      const r2 = await h.json<{ reportCount: number; autoFolded: boolean }>('/api/report', {
        cookie: charlieCookie,
        body: { targetType: 'post', targetId: postId, reasonCode: 'abuse' },
      });
      expect(r2.status).toBe(200);
      expect(r2.body.data?.reportCount).toBe(2);
      expect(r2.body.data?.autoFolded).toBe(false);
      expect(h.webhookCalls.length).toBe(beforeHooks);

      // Reporter 3: Dave -> auto-fold + webhook fired!
      const r3 = await h.json<{ reportCount: number; autoFolded: boolean }>('/api/report', {
        cookie: daveCookie,
        body: { targetType: 'post', targetId: postId, reasonCode: 'bullying' },
      });
      expect(r3.status).toBe(200);
      expect(r3.body.data?.reportCount).toBe(3);
      expect(r3.body.data?.autoFolded).toBe(true);

      // Post is now folded in DB and hidden from normal users
      const row = (await h.db.select().from(posts).where(eq(posts.id, postId)))[0];
      expect(row?.status).toBe('folded');
      expect((await h.json(`/api/post?id=${postId}`, { cookie: bobCookie })).status).toBe(404);

      // Admin webhook received alert
      expect(h.webhookCalls.length).toBe(beforeHooks + 1);
      expect(h.webhookCalls[h.webhookCalls.length - 1]?.url).toBe(WEBHOOK_URL);
      expect(h.webhookCalls[h.webhookCalls.length - 1]?.body).toContain(postId);
    });
  });

  describe('R2 Upload: presign, quarantine isolation, Magic Bytes reject, SHA-256 dedup & private media gate', () => {
    it('enforces quarantine -> Magic Bytes reject for SVG -> approve promotion -> SHA-256 dedup -> private media gate', async () => {
      // 1. Disguised SVG uploaded under image/webp -> rejected by Magic Bytes & deleted from storage
      const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
      const svgSha = sha256Hex(svgBytes);
      const svgPre = await h.json<{ mediaId: string; r2Key: string }>('/api/upload/presign', {
        cookie: aliceCookie,
        body: { sha256: svgSha, mimeType: 'image/webp', sizeBytes: svgBytes.length, visibility: 'public' },
      });
      expect(svgPre.status).toBe(200);
      expect(svgPre.body.data!.r2Key.startsWith('quarantine/')).toBe(true);

      // Quarantine media cannot be attached to a post before completion
      const attachQuar = await h.json('/api/post', {
        cookie: aliceCookie,
        body: { block: 'discussion', title: '尝试附带隔离图', content: '不应放行', mediaIds: [svgPre.body.data!.mediaId] },
      });
      expect(attachQuar.status).toBe(400);
      expect(attachQuar.body.error?.code).toBe('MEDIA_NOT_READY');

      // Simulate client PUTting disguised SVG bytes to R2 quarantine key
      h.storage.putTestObject(svgPre.body.data!.r2Key, svgBytes, 'image/webp');
      const svgDone = await h.json('/api/upload/complete', {
        cookie: aliceCookie,
        body: { mediaId: svgPre.body.data!.mediaId },
      });
      expect(svgDone.status).toBe(400);
      expect(svgDone.body.error?.code).toBe('INVALID_MAGIC_BYTES');
      expect(h.storage.hasObject(svgPre.body.data!.r2Key)).toBe(false);

      // H1 反投毒：Magic Bytes 失败只删除隔离记录，不得把客户端自报的 sha256 写入全局黑名单；
      // 其他用户仍可重新申请上传同一 sha256（真正的全局封禁只来自服务端重算哈希 + IMS/人工封禁）
      const svgRetry = await h.json<{ mediaId: string; deduplicated: boolean }>('/api/upload/presign', {
        cookie: bobCookie,
        body: { sha256: svgSha, mimeType: 'image/webp', sizeBytes: svgBytes.length, visibility: 'public' },
      });
      expect(svgRetry.status).toBe(200);
      expect(svgRetry.body.data?.deduplicated).toBe(false);
      const svgRows = await h.db
        .select({ status: mediaAssets.status })
        .from(mediaAssets)
        .where(eq(mediaAssets.sha256, svgSha));
      expect(svgRows.some((r) => r.status === 'blocked')).toBe(false);

      // 2. Genuine WebP upload -> quarantine -> promoted to approved/public -> SHA-256 dedup hit!
      const webpSha = sha256Hex(WEBP_BYTES);
      const pubPre = await h.json<{ deduplicated: boolean; mediaId: string; r2Key: string }>('/api/upload/presign', {
        cookie: aliceCookie,
        body: { sha256: webpSha, mimeType: 'image/webp', sizeBytes: WEBP_BYTES.length, visibility: 'public' },
      });
      expect(pubPre.status).toBe(200);
      expect(pubPre.body.data?.deduplicated).toBe(false);
      const pubQuarKey = pubPre.body.data!.r2Key;
      h.storage.putTestObject(pubQuarKey, WEBP_BYTES, 'image/webp');

      const pubDone = await h.json<{ status: string; url: string | null }>('/api/upload/complete', {
        cookie: aliceCookie,
        body: { mediaId: pubPre.body.data!.mediaId },
      });
      expect(pubDone.status).toBe(200);
      expect(pubDone.body.data?.status).toBe('approved');
      expect(pubDone.body.data?.url).toMatch(/^https:\/\/img\.school\.test\/approved\/public\//);
      expect(h.storage.hasObject(pubQuarKey)).toBe(false);

      // Bob uploads identical public WebP -> must NOT cross-user deduplicate (prevents hash oracle & 403 ownership mismatch)
      const crossDedup = await h.json<{ deduplicated: boolean; mediaId: string; url: string | null }>('/api/upload/presign', {
        cookie: bobCookie,
        body: { sha256: webpSha, mimeType: 'image/webp', sizeBytes: WEBP_BYTES.length, visibility: 'public' },
      });
      expect(crossDedup.status).toBe(200);
      expect(crossDedup.body.data?.deduplicated).toBe(false);
      expect(crossDedup.body.data?.mediaId).not.toBe(pubPre.body.data!.mediaId);

      // Alice re-uploads her own identical public WebP -> instant same-user SHA-256 deduplication!
      const dedup = await h.json<{ deduplicated: boolean; mediaId: string; url: string }>('/api/upload/presign', {
        cookie: aliceCookie,
        body: { sha256: webpSha, mimeType: 'image/webp', sizeBytes: WEBP_BYTES.length, visibility: 'public' },
      });
      expect(dedup.status).toBe(200);
      expect(dedup.body.data?.deduplicated).toBe(true);
      expect(dedup.body.data?.mediaId).toBe(pubPre.body.data!.mediaId);

      // 3. Private media permission gate (no public URL; only authorized viewers get presigned read URL)
      const pngSha = sha256Hex(PNG_BYTES);
      const privPre = await h.json<{ mediaId: string; r2Key: string }>('/api/upload/presign', {
        cookie: aliceCookie,
        body: { sha256: pngSha, mimeType: 'image/png', sizeBytes: PNG_BYTES.length, visibility: 'private' },
      });
      expect(privPre.status).toBe(200);
      const privMediaId = privPre.body.data!.mediaId;
      h.storage.putTestObject(privPre.body.data!.r2Key, PNG_BYTES, 'image/png');

      const privDone = await h.json<{ status: string; url: string | null }>('/api/upload/complete', {
        cookie: aliceCookie,
        body: { mediaId: privMediaId },
      });
      expect(privDone.status).toBe(200);
      expect(privDone.body.data?.status).toBe('approved');
      expect(privDone.body.data?.url).toBeNull();

      // Attach private image to a `selected` post visible ONLY to Alice & Bob
      const selWithImg = await h.json<{ id: string }>('/api/post', {
        cookie: aliceCookie,
        body: {
          block: 'discussion',
          title: '带私密图的限定帖',
          content: '只有鲍勃能看图',
          visibility: 'selected',
          allowedUserIds: [bobId],
          mediaIds: [privMediaId],
        },
      });
      expect(selWithImg.status).toBe(200);

      // Alice (uploader) & Bob (allowed viewer) can obtain 5-min presigned read URL; Charlie gets 404!
      const aliceRead = await h.json<{ url: string; expiresIn: number }>(`/api/upload/private/${privMediaId}`, {
        cookie: aliceCookie,
      });
      expect(aliceRead.status).toBe(200);
      expect(aliceRead.body.data?.expiresIn).toBe(300);

      const bobRead = await h.json<{ url: string }>(`/api/upload/private/${privMediaId}`, { cookie: bobCookie });
      expect(bobRead.status).toBe(200);
      expect(bobRead.body.data?.url).toBeTruthy();

      const charlieRead = await h.json(`/api/upload/private/${privMediaId}`, { cookie: charlieCookie });
      expect(charlieRead.status).toBe(404);

      // Charlie cannot attach Alice's private media to his own post
      const stealMedia = await h.json('/api/post', {
        cookie: charlieCookie,
        body: { block: 'discussion', title: '盗图', content: '不应成功', mediaIds: [privMediaId] },
      });
      expect(stealMedia.status).toBe(403);
    });
  });

  describe('P1-8 Admin capability parity, ETag 304 & Chat Realtime broadcast', () => {
    it('backend admin route guards match shared canAdminCap() 100%', async () => {
      // Give Bob MODERATOR_PERMISSIONS (no ACCESS_ADMIN) -> 403 on all admin routes
      await h.db.update(users).set({ permissions: MODERATOR_PERMISSIONS }).where(eq(users.id, bobId));
      expect(canAdminCap(MODERATOR_PERMISSIONS, 'overview')).toBe(false);
      expect((await h.json('/api/admin/overview', { cookie: bobCookie })).status).toBe(403);
      expect((await h.json('/api/admin/forbidden-words', { cookie: bobCookie })).status).toBe(403);

      // Give Bob ACCESS_ADMIN | MODERATE_POST only (no MANAGE_USER, no MANAGE_CONFIG)
      const modAdminPerm = DEFAULT_USER_PERMISSIONS | PERM.ACCESS_ADMIN | PERM.MODERATE_POST;
      await h.db.update(users).set({ permissions: modAdminPerm }).where(eq(users.id, bobId));

      expect(canAdminCap(modAdminPerm, 'overview')).toBe(true);
      expect((await h.json('/api/admin/overview', { cookie: bobCookie })).status).toBe(200);

      expect(canAdminCap(modAdminPerm, 'moderatePost')).toBe(true);
      expect((await h.json('/api/admin/review-queue', { cookie: bobCookie })).status).toBe(200);

      expect(canAdminCap(modAdminPerm, 'forbiddenWords')).toBe(true);
      expect((await h.json('/api/admin/forbidden-words', { cookie: bobCookie })).status).toBe(200);

      // P1-8 exact mismatches fixed: ipLogs, users, config MUST be 403!
      expect(canAdminCap(modAdminPerm, 'ipLogs')).toBe(false);
      expect((await h.json('/api/admin/ip-logs', { cookie: bobCookie })).status).toBe(403);

      expect(canAdminCap(modAdminPerm, 'manageUsers')).toBe(false);
      expect((await h.json('/api/admin/users', { cookie: bobCookie })).status).toBe(403);

      expect(canAdminCap(modAdminPerm, 'manageConfig')).toBe(false);
      expect((await h.json('/api/admin/config', { method: 'PUT', cookie: bobCookie, body: { siteName: 'hack' } })).status).toBe(403);

      // Restore Bob to normal permissions
      await h.db.update(users).set({ permissions: DEFAULT_USER_PERMISSIONS }).where(eq(users.id, bobId));
    });

    it('returns weak ETag and 304 Not Modified on matching If-None-Match', async () => {
      const r1 = await h.req('/api/config');
      expect(r1.status).toBe(200);
      const etag = r1.headers.get('etag');
      expect(etag).toMatch(/^W\/"/);

      const r2 = await h.req('/api/config', { headers: { 'If-None-Match': etag! } });
      expect(r2.status).toBe(304);
    });

    it('persists chat messages & broadcasts new/recall events via Realtime hook', async () => {
      const before = h.broadcastCalls.length;
      const send = await h.json<{ message: { id: string } }>('/api/chat/messages', {
        cookie: aliceCookie,
        body: { room: 'public', content: '大家好，Realtime 测试！' },
      });
      expect(send.status).toBe(200);
      const msgId = send.body.data!.message.id;
      expect(h.broadcastCalls.length).toBe(before + 1);
      expect(h.broadcastCalls[before]?.roomId).toBe('public');

      // Recall message
      const del = await h.json('/api/chat/messages', {
        method: 'DELETE',
        cookie: aliceCookie,
        body: { id: msgId },
      });
      expect(del.status).toBe(200);
      expect(h.broadcastCalls.length).toBe(before + 2);
    });

    it('enforces single public chatroom (no study/life rooms, normalizes legacy room params to public)', async () => {
      // Shared contract: single 'public' room only, no verbose description/announcement
      expect(DEFAULT_CHAT_ROOM_ID).toBe('public');
      expect([...CHAT_ROOM_IDS]).toEqual(['public']);
      expect(CHAT_ROOMS).toEqual([{ id: 'public', name: '公共聊天室' }]);
      expect(chatRoomIdSchema.safeParse('public').success).toBe(true);
      expect(chatRoomIdSchema.safeParse('study').success).toBe(false);
      expect(chatRoomIdSchema.safeParse('life').success).toBe(false);

      // GET /api/chat/rooms returns strictly one 'public' room without description/announcement
      const roomsRes = await h.json<{ rooms: Array<Record<string, unknown>> }>('/api/chat/rooms');
      expect(roomsRes.status).toBe(200);
      expect(roomsRes.body.data?.rooms).toHaveLength(1);
      const onlyRoom = roomsRes.body.data!.rooms[0]!;
      expect(onlyRoom.id).toBe('public');
      expect(onlyRoom.name).toBe('公共聊天室');
      expect('description' in onlyRoom).toBe(false);
      expect('announcement' in onlyRoom).toBe(false);

      // Legacy room='study' on POST normalizes cleanly to 'public' (both stored & broadcast)
      const before = h.broadcastCalls.length;
      const sendLegacy = await h.json<{ message: { id: string; roomId: string } }>('/api/chat/messages', {
        cookie: aliceCookie,
        body: { room: 'study', roomId: 'life', content: '单房间归一化验证消息' },
      });
      expect(sendLegacy.status).toBe(200);
      expect(sendLegacy.body.data?.message.roomId).toBe('public');
      expect(h.broadcastCalls[before]?.roomId).toBe('public');

      // Legacy room='life' on GET reads the same single public stream containing that message
      const getLegacy = await h.json<{ items: Array<{ id: string; roomId: string }> }>('/api/chat/messages?room=life&limit=10');
      expect(getLegacy.status).toBe(200);
      const found = getLegacy.body.data?.items.find((m) => m.id === sendLegacy.body.data?.message.id);
      expect(found).toBeDefined();
      expect(found?.roomId).toBe('public');
    });
  });

  describe('Invite-only registration & per-level/role invite quotas', () => {
    it('invite code is optional by default and enforced when requireInviteCode is on', async () => {
      // 默认关闭：无邀请码可直接注册
      const optPhone = '13820269001';
      const optSms = await h.sendPhoneCode(optPhone, '203.0.113.80');
      const noCode = await h.json<{ user: { id: string } }>('/api/auth/register', {
        ip: '203.0.113.80',
        body: {
          username: '20269001',
          nickname: '无码同学',
          phone: optPhone,
          smsCode: optSms,
          password: 'UserPass123!',
        },
      });
      expect(noCode.status).toBe(200);

      // 填写了无效邀请码仍然拒绝（选填不等于免校验）
      const badPhone = '13820269002';
      const badSms = await h.sendPhoneCode(badPhone, '203.0.113.80');
      const badCode = await h.json('/api/auth/register', {
        ip: '203.0.113.80',
        body: {
          username: '20269002',
          nickname: '错码同学',
          phone: badPhone,
          smsCode: badSms,
          password: 'UserPass123!',
          inviteCode: 'NOTEXIST9',
        },
      });
      expect(badCode.status).toBe(403);
      expect(badCode.body.error?.code).toBe('INVALID_INVITE_CODE');

      // 打开开关后必须填写
      const switchOn = await h.json('/api/admin/config', {
        method: 'PUT',
        cookie: adminCookie,
        body: { requireInviteCode: true },
      });
      expect(switchOn.status).toBe(200);

      const reqPhone = '13820269003';
      const reqSms = await h.sendPhoneCode(reqPhone, '203.0.113.80');
      const missing = await h.json('/api/auth/register', {
        ip: '203.0.113.80',
        body: {
          username: '20269003',
          nickname: '强制同学',
          phone: reqPhone,
          smsCode: reqSms,
          password: 'UserPass123!',
        },
      });
      expect(missing.status).toBe(403);
      expect(missing.body.error?.code).toBe('INVALID_INVITE_CODE');

      // 还原开关，避免影响后续用例
      const switchOff = await h.json('/api/admin/config', {
        method: 'PUT',
        cookie: adminCookie,
        body: { requireInviteCode: false },
      });
      expect(switchOff.status).toBe(200);
    });

    it('enforces Lv1=2 quota, deducts from inviter on registration, unlocks more on level-up, and supports dev custom maxUses & revoke', async () => {
      // Register a fresh Lv1 user via admin invite
      const seedInv = await h.json<{ invite: { code: string } }>('/api/auth/invites', {
        cookie: adminCookie,
        body: { maxUses: 2, note: 'fresh-lv1' },
      });
      expect(seedInv.status).toBe(200);
      const freshPhone = '13820269010';
      const freshSmsCode = await h.sendPhoneCode(freshPhone, '203.0.113.79');
      const freshReg = await h.json<{ user: { id: string } }>('/api/auth/register', {
        ip: '203.0.113.79',
        body: {
          username: '20269010',
          nickname: '新生Lv1',
          phone: freshPhone,
          smsCode: freshSmsCode,
          password: 'UserPass123!',
          inviteCode: seedInv.body.data!.invite.code,
        },
      });
      expect(freshReg.status).toBe(200);
      const lv1UserId = freshReg.body.data!.user.id;
      const lv1Cookie = extractSessionCookie(freshReg.res);

      // Check Lv1 initial quota: 2
      const list1 = await h.json<{ quota: number | null; usedCount: number; remaining: number | null }>(
        '/api/auth/invites',
        { cookie: lv1Cookie },
      );
      expect(list1.status).toBe(200);
      expect(list1.body.data?.quota).toBe(2);
      expect(list1.body.data?.remaining).toBe(2);

      // Lv1 cannot create a code with maxUses=3
      const tooMany = await h.json('/api/auth/invites', {
        cookie: lv1Cookie,
        body: { maxUses: 3 },
      });
      expect(tooMany.status).toBe(400);
      expect(tooMany.body.error?.code).toBe('INVITE_QUOTA_EXCEEDED');

      // Lv1 creates codeA (maxUses=2)
      const cA = await h.json<{ invite: { id: string; code: string } }>('/api/auth/invites', {
        cookie: lv1Cookie,
        body: { maxUses: 2, note: '给同学' },
      });
      expect(cA.status).toBe(200);
      const codeA = cA.body.data!.invite.code;

      // Register 2 users with codeA -> deducts 2 from Lv1 user's main quota
      const phone1 = '13820269011';
      const phone2 = '13820269012';
      const smsCode1 = await h.sendPhoneCode(phone1, '203.0.113.81');
      const r1 = await h.json<{ user: { id: string } }>('/api/auth/register', {
        ip: '203.0.113.81',
        body: {
          username: '20269011',
          nickname: '受邀一',
          phone: phone1,
          smsCode: smsCode1,
          password: 'UserPass123!',
          inviteCode: codeA,
        },
      });
      expect(r1.status).toBe(200);

      const smsCode2 = await h.sendPhoneCode(phone2, '203.0.113.82');
      const r2 = await h.json<{ user: { id: string } }>('/api/auth/register', {
        ip: '203.0.113.82',
        body: {
          username: '20269012',
          nickname: '受邀二',
          phone: phone2,
          smsCode: smsCode2,
          password: 'UserPass123!',
          inviteCode: codeA,
        },
      });
      expect(r2.status).toBe(200);

      // Lv1 user now has 0 remaining
      const list2 = await h.json<{ quota: number | null; usedCount: number; remaining: number | null }>(
        '/api/auth/invites',
        { cookie: lv1Cookie },
      );
      expect(list2.body.data?.usedCount).toBe(2);
      expect(list2.body.data?.remaining).toBe(0);

      // Cannot create more codes while at 0 remaining
      const exhausted = await h.json('/api/auth/invites', {
        cookie: lv1Cookie,
        body: { maxUses: 1 },
      });
      expect(exhausted.status).toBe(403);
      expect(exhausted.body.error?.code).toBe('INVITE_QUOTA_EXCEEDED');

      // Level user up to Lv2 (quota=5) -> remaining becomes 5 - 2 = 3
      await h.db.update(users).set({ level: 2, exp: 50 }).where(eq(users.id, lv1UserId));
      const list3 = await h.json<{ quota: number | null; usedCount: number; remaining: number | null }>(
        '/api/auth/invites',
        { cookie: lv1Cookie },
      );
      expect(list3.body.data?.quota).toBe(5);
      expect(list3.body.data?.remaining).toBe(3);

      // Create a 2-use code and revoke it -> registration fails
      const cRev = await h.json<{ invite: { id: string; code: string } }>('/api/auth/invites', {
        cookie: lv1Cookie,
        body: { maxUses: 2 },
      });
      expect(cRev.status).toBe(200);
      const revRes = await h.json(`/api/auth/invites/${cRev.body.data!.invite.id}`, {
        method: 'DELETE',
        cookie: lv1Cookie,
      });
      expect(revRes.status).toBe(200);

      const rRev = await h.json('/api/auth/register', {
        ip: '203.0.113.83',
        body: {
          username: '20269013',
          nickname: '作废码',
          phone: '13820269013',
          smsCode: '123456',
          password: 'UserPass123!',
          inviteCode: cRev.body.data!.invite.code,
        },
      });
      expect(rRev.status).toBe(403);
      expect(rRev.body.error?.code).toBe('INVALID_INVITE_CODE');

      // dev (adminCookie) has unlimited quota (null) and can set custom maxUses (e.g. 2000)
      const devInv = await h.json<{ quota: number | null; invite: { maxUses: number } }>('/api/auth/invites', {
        cookie: adminCookie,
        body: { maxUses: 2000, note: '全校招新' },
      });
      expect(devInv.status).toBe(200);
      expect(devInv.body.data?.quota).toBeNull();
      expect(devInv.body.data?.invite.maxUses).toBe(2000);
    });
  });

  describe('Quick Feedback System & DoS Protection', () => {
    it('delivers issue DMs & notifications to all dev-tagged users and enforces rate/duplicate limits', async () => {
      // Unauthenticated request is rejected
      const unauth = await h.json('/api/feedback', {
        ip: '203.0.113.150',
        body: { category: 'bug', title: '未登录反馈', content: '这里应该被拒绝访问' },
      });
      expect(unauth.status).toBe(401);

      // The only developer is the sender. Failed delivery must not consume the
      // sender's cooldown or block an identical retry after a recipient is added.
      const retry = {
        cookie: adminCookie,
        ip: '203.0.113.153',
        body: {
          category: 'bug',
          title: '快传页面反馈',
          content: '页面加载失败，重新打开后仍然无法显示。',
          pageUrl: '/toys/transfer/example-pickup?search=example-query#example-fragment',
        },
      };
      const unavailable = await h.json('/api/feedback', retry);
      expect(unavailable.status).toBe(503);
      expect(unavailable.body.error?.code).toBe('FEEDBACK_UNAVAILABLE');

      // Grant bob the 'dev' specialTitle (and charlie 'Admin' to ensure Admin-only does not get dev issue DMs)
      const grantBob = await h.json('/api/admin/users', {
        method: 'PATCH',
        cookie: adminCookie,
        body: { userId: bobId, specialTitle: 'dev' },
      });
      expect(grantBob.status).toBe(200);

      const retried = await h.json<{ issueId: string; deliveredCount: number }>('/api/feedback', retry);
      expect(retried.status).toBe(201);
      expect(retried.body.data?.deliveredCount).toBe(1);
      const issue = retried.body.data!.issueId;
      const [audit] = await h.db.select().from(auditLogs).where(eq(auditLogs.targetId, issue));
      expect(audit?.detail).toMatchObject({ pageUrl: '/toys/transfer', recipientCount: 1 });
      const dm = await h.json<{ items: Array<{ content: string }> }>(`/api/messages/with/${bobId}`, {
        cookie: adminCookie,
      });
      const content = dm.body.data?.items.find(message => message.content.includes(issue))?.content;
      expect(content).toContain('页面：/toys/transfer\n');
      expect(content).not.toContain('example-');

      const grantCharlie = await h.json('/api/admin/users', {
        method: 'PATCH',
        cookie: adminCookie,
        body: { userId: charlieId, specialTitle: 'Admin' },
      });
      expect(grantCharlie.status).toBe(200);

      // Alice submits a quick feedback issue
      const fbRes = await h.json<{ issueId: string; deliveredCount: number }>('/api/feedback', {
        cookie: aliceCookie,
        ip: '203.0.113.151',
        body: {
          category: 'bug',
          title: '帖子图片加载偶尔闪烁',
          content: '在深色模式下切换首页和板块时图片会闪一下，期望修复。',
          pageUrl: '/articles',
          contact: 'alice@test.edu',
        },
      });
      expect(fbRes.status).toBe(201);
      expect(fbRes.body.data?.issueId).toMatch(/^fb_/);
      // Both super_admin (dev) and bob (dev) should receive it; charlie (Admin) should not
      expect(fbRes.body.data?.deliveredCount).toBe(2);

      // Admin (super_admin -> dev) receives DM from Alice
      const adminDm = await h.json<{ items: Array<{ content: string }> }>(`/api/messages/with/${aliceId}`, {
        cookie: adminCookie,
      });
      expect(adminDm.status).toBe(200);
      expect(adminDm.body.data?.items.some((m) => m.content.includes('帖子图片加载偶尔闪烁'))).toBe(true);

      // Bob (dev) receives DM and notification
      const bobDm = await h.json<{ items: Array<{ content: string }> }>(`/api/messages/with/${aliceId}`, {
        cookie: bobCookie,
      });
      expect(bobDm.status).toBe(200);
      expect(bobDm.body.data?.items.some((m) => m.content.includes(fbRes.body.data!.issueId))).toBe(true);

      const bobNotif = await h.json<{ items: Array<{ type: string; title: string }> }>('/api/notifications', {
        cookie: bobCookie,
      });
      expect(bobNotif.status).toBe(200);
      expect(bobNotif.body.data?.items.some((n) => n.type === 'feedback' && n.title.includes('帖子图片加载偶尔闪烁'))).toBe(true);

      // Charlie (Admin, not dev) does NOT receive the issue DM
      const charlieDm = await h.json<{ items: Array<{ content: string }> }>(`/api/messages/with/${aliceId}`, {
        cookie: charlieCookie,
      });
      expect(charlieDm.status).toBe(200);
      expect(charlieDm.body.data?.items.some((m) => m.content.includes('帖子图片加载偶尔闪烁'))).toBe(false);

      // Duplicate submission from Alice is blocked (429 DUPLICATE_SPAM)
      const dupRes = await h.json('/api/feedback', {
        cookie: aliceCookie,
        ip: '203.0.113.151',
        body: {
          category: 'bug',
          title: '帖子图片加载偶尔闪烁',
          content: '在深色模式下切换首页和板块时图片会闪一下，期望修复。',
        },
      });
      expect(dupRes.status).toBe(429);
      expect(dupRes.body.error?.code).toBe('DUPLICATE_SPAM');

      // Different content from Alice within 60s cooldown is blocked (429 RATE_LIMITED)
      const cooldownRes = await h.json('/api/feedback', {
        cookie: aliceCookie,
        ip: '203.0.113.151',
        body: {
          category: 'ux',
          title: '另一个界面建议',
          content: '希望支持键盘快捷键打开搜索栏。',
        },
      });
      expect(cooldownRes.status).toBe(429);
      expect(cooldownRes.body.error?.code).toBe('RATE_LIMITED');
      expect(cooldownRes.res.headers.get('retry-after')).toBeTruthy();

      // IP burst limit (max 3 per 10 min from same IP across multiple accounts)
      const sharedIp = '203.0.113.152';
      for (let i = 0; i < 3; i += 1) {
        const senderCookie = i === 0 ? bobCookie : i === 1 ? charlieCookie : daveCookie;
        const okRes = await h.json('/api/feedback', {
          cookie: senderCookie,
          ip: sharedIp,
          body: {
            category: 'other',
            title: `同IP测试反馈-${i}`,
            content: `这是同IP下的第 ${i + 1} 条正常反馈内容。`,
          },
        });
        expect(okRes.status).toBe(201);
      }
      const ipBlocked = await h.json('/api/feedback', {
        cookie: adminCookie,
        ip: sharedIp,
        body: {
          category: 'other',
          title: '同IP第4条应被拦截',
          content: '超过同IP 10分钟上限后应该返回429限流错误。',
        },
      });
      expect(ipBlocked.status).toBe(429);
      expect(ipBlocked.body.error?.code).toBe('RATE_LIMITED');
    });
  });
});
