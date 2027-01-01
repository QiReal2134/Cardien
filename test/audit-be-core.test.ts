import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { listActivePinned } from '@server/db/queries/pinned';
import { findUsersByIdentifier, resolveUserIdentifiers } from '@server/db/queries/user-lookup';
import {
  blocks,
  directMessages,
  emailSubscriptions,
  forbiddenWords,
  mediaAssets,
  pinnedItems,
  posts,
  postTags,
  sessions,
  tags,
  users,
  votes,
} from '@server/db/schema';
import { parseEnv, validateStartupEnv } from '@server/env';
import { hashSessionToken, normalizeAccount } from '@server/middleware/auth';
import { isSoftWallAllowedRequest } from '@server/middleware/login-wall';
import { checkSlidingWindowLimit } from '@server/middleware/rate-limit';
import {
  AtomicCounterKvStore,
  createKvStore,
  MemoryKvStore,
  RedisKvStore,
  type ExternalKvBinding,
  type KvStore,
} from '@server/services/cache-kv';
import { MailDeliveryError, MemoryMailSender, SmtpMailSender } from '@server/services/mailer';
import { hashPassword, randomId, randomToken } from '@server/services/password';
import { LocalDiskStorageService } from '@server/services/storage-local';
import { MemoryStorageService } from '@server/services/storage-r2';
import { ERROR_CODES, MAX_SESSIONS_PER_USER } from '@shared/constants';
import { DEFAULT_USER_PERMISSIONS } from '@shared/permissions';

const ORIGIN = 'https://audit-core.example.test';
const SETUP_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718';

function extractCookie(res: Response, name: string): string {
  const raw = res.headers.getSetCookie?.() ?? (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
  for (const line of raw) {
    const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(line);
    if (m) return `${name}=${m[1]}`;
  }
  return '';
}

function getAllSetCookies(res: Response): string[] {
  return res.headers.getSetCookie?.() ?? (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')!] : []);
}

async function startTcpServer(
  onConnection: (sock: net.Socket, connIndex: number) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
  let idx = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    onConnection(sock, ++idx);
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

function parseRespCommands(buf: string): { commands: string[][]; rest: string } {
  const commands: string[][] = [];
  let cursor = 0;
  while (cursor < buf.length) {
    if (buf[cursor] !== '*') break;
    const lineEnd = buf.indexOf('\r\n', cursor);
    if (lineEnd === -1) break;
    const count = Number(buf.slice(cursor + 1, lineEnd));
    let pos = lineEnd + 2;
    const args: string[] = [];
    let incomplete = false;
    for (let i = 0; i < count; i += 1) {
      if (buf[pos] !== '$') {
        incomplete = true;
        break;
      }
      const lenEnd = buf.indexOf('\r\n', pos);
      if (lenEnd === -1) {
        incomplete = true;
        break;
      }
      const len = Number(buf.slice(pos + 1, lenEnd));
      const start = lenEnd + 2;
      if (buf.length < start + len + 2) {
        incomplete = true;
        break;
      }
      args.push(buf.slice(start, start + len));
      pos = start + len + 2;
    }
    if (incomplete) break;
    commands.push(args);
    cursor = pos;
  }
  return { commands, rest: buf.slice(cursor) };
}

describe('Audit BE-Core Regression Suite (BC-1..BC-13, FC-5, VBE-1, VBE-3, PLG-BE-6, INF-5)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length) {
      await cleanups.pop()!().catch(() => {});
    }
  });

  async function setupApp(opts: {
    nowRef?: { ms: number };
    env?: Record<string, string | number | boolean>;
    storage?: MemoryStorageService | LocalDiskStorageService;
    kv?: KvStore;
    mailSender?: MemoryMailSender;
    fetchFn?: typeof fetch;
    waitUntilTasks?: Promise<unknown>[];
    skipInit?: boolean;
  } = {}) {
    const dbHandle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
    cleanups.push(() => dbHandle.close());
    const nowRef = opts.nowRef ?? { ms: Date.UTC(2026, 5, 1, 12, 0, 0) };
    const kv = opts.kv ?? new MemoryKvStore({ now: () => nowRef.ms });
    const mailSender = opts.mailSender ?? new MemoryMailSender();
    const storage = opts.storage ?? new MemoryStorageService();
    const waitUntilTasks = opts.waitUntilTasks ?? [];

    const app = createApp({
      db: dbHandle.db,
      kv,
      storage,
      mailSender,
      fetchFn: opts.fetchFn,
      now: () => nowRef.ms,
      waitUntil: (p) => {
        waitUntilTasks.push(p);
      },
      env: {
        NODE_ENV: 'production',
        SITE_ORIGIN: ORIGIN,
        SETUP_TOKEN,
        IP_RATE_LIMIT: 500,
        ...opts.env,
      },
    });

    async function jsonReq<T = any>(
      path: string,
      reqOpts: {
        method?: string;
        body?: unknown;
        cookie?: string;
        ip?: string;
        headers?: Record<string, string>;
      } = {},
    ) {
      const method = reqOpts.method ?? (reqOpts.body !== undefined ? 'POST' : 'GET');
      const headers: Record<string, string> = {
        'EO-Connecting-IP': reqOpts.ip ?? '203.0.113.10',
      };
      if (method !== 'GET' && method !== 'HEAD') {
        headers.Origin = ORIGIN;
        headers['Sec-Fetch-Site'] = 'same-origin';
        if (reqOpts.body !== undefined) headers['Content-Type'] = 'application/json';
      }
      if (reqOpts.cookie) headers.Cookie = reqOpts.cookie;
      Object.assign(headers, reqOpts.headers ?? {});
      const res = await app.request(`${ORIGIN}${path}`, {
        method,
        headers,
        body: reqOpts.body !== undefined ? JSON.stringify(reqOpts.body) : undefined,
      });
      const text = await res.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* non-JSON */
      }
      return { res, status: res.status, body: parsed as T, text };
    }

    let adminCookie = '';
    if (!opts.skipInit) {
      const init = await jsonReq('/api/setup/initialize', {
        headers: { 'x-setup-token': SETUP_TOKEN },
        body: {
          siteMode: 'forum',
          adminUsername: 'owner',
          adminPassword: 'OwnerPassword123!',
          siteName: 'Audit Core',
          loginWall: 'none',
        },
      });
      expect(init.status).toBe(200);
      const login = await jsonReq('/api/auth/login', {
        body: { account: 'owner', password: 'OwnerPassword123!' },
      });
      expect(login.status).toBe(200);
      adminCookie = extractCookie(login.res, 'cardien_session');
    }

    return { db: dbHandle.db, app, kv, mailSender, storage, nowRef, waitUntilTasks, jsonReq, adminCookie };
  }

  /* ========================================================================
     BC-1: RedisKvStore post-connect error, AUTH/SELECT race, timeout desync & RL fallback
     ======================================================================== */
  it('BC-1: sequences AUTH/SELECT before commands, survives post-connect socket errors, resets on timeout, and falls back in rate-limit', async () => {
    const commandLog: string[][] = [];
    let activeSocket: net.Socket | null = null;
    let stallNextGet = false;

    const srv = await startTcpServer((sock, connIndex) => {
      activeSocket = sock;
      sock.on('error', () => {});
      let acc = '';
      sock.on('data', (chunk) => {
        acc += chunk.toString('utf8');
        const { commands, rest } = parseRespCommands(acc);
        acc = rest;
        for (const cmd of commands) {
          commandLog.push([`c${connIndex}`, ...cmd]);
          const op = (cmd[0] || '').toUpperCase();
          if (op === 'AUTH') {
            setTimeout(() => {
              if (!sock.destroyed) sock.write('+OK\r\n');
            }, 25);
          } else if (op === 'SELECT') {
            setTimeout(() => {
              if (!sock.destroyed) sock.write('+OK\r\n');
            }, 25);
          } else if (op === 'GET') {
            if (stallNextGet) {
              stallNextGet = false;
              // Write partial RESP frame and never finish -> triggers timeout
              sock.write('$10\r\nabc');
            } else {
              const key = cmd[1] || '';
              sock.write(`$${Buffer.byteLength(key)}\r\n${key}\r\n`);
            }
          } else if (op === 'EVAL') {
            sock.write(':7\r\n');
          } else {
            sock.write('+OK\r\n');
          }
        }
      });
    });
    cleanups.push(srv.close);

    const redis = new RedisKvStore(`redis://:secretpass@127.0.0.1:${srv.port}/2`, {
      keyPrefix: 't:',
      commandTimeoutMs: 120,
    });
    cleanups.push(() => redis.close());

    // 1. Concurrent calls while AUTH & SELECT are still in-flight must wait until both succeed
    const [r1, r2] = await Promise.all([redis.get('k1'), redis.get('k2')]);
    expect(r1).toBe('t:k1');
    expect(r2).toBe('t:k2');
    expect(commandLog[0]).toEqual(['c1', 'AUTH', 'secretpass']);
    expect(commandLog[1]).toEqual(['c1', 'SELECT', '2']);
    expect(commandLog[2]![1]).toBe('GET');
    expect(commandLog[3]![1]).toBe('GET');

    // 2. Post-connect TCP RST / socket error must NOT emit uncaught error; subsequent call reconnects cleanly
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      // Send a real TCP RST from server to client socket (triggers ECONNRESET on RedisKvStore's client socket)
      activeSocket!.resetAndDestroy();
      await new Promise((r) => setTimeout(r, 40));
      // Also verify directly emitting 'error' on the active client socket after reconnecting is caught cleanly
      const beforeDirectErr = await redis.get('k3');
      expect(beforeDirectErr).toBe('t:k3');
      const clientSock = (redis as unknown as { socket: net.Socket | null }).socket;
      expect(clientSock).not.toBeNull();
      clientSock!.emit('error', new Error('EPIPE simulated on client'));
      await new Promise((r) => setTimeout(r, 20));
      expect(uncaught).toHaveLength(0);
      const afterErr = await redis.get('k4');
      expect(afterErr).toBe('t:k4');
    } finally {
      process.off('uncaughtException', onUncaught);
    }

    // 3. Command timeout destroys socket and clears stale recvBuffer so next call doesn't desync
    stallNextGet = true;
    await expect(redis.get('stalled')).rejects.toThrow(/timeout/i);
    const afterTimeout = await redis.get('fresh');
    expect(afterTimeout).toBe('t:fresh');

    // 4. Rate limiter catches KV outages, warns throttled, and /api/health never 500s
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const brokenKv: KvStore = {
      get: async () => { throw new Error('Redis connection refused'); },
      put: async () => { throw new Error('Redis connection refused'); },
      delete: async () => { throw new Error('Redis connection refused'); },
      incrWithTtl: async () => { throw new Error('Redis connection refused'); },
    };
    const rl1 = await checkSlidingWindowLimit(brokenKv, 'bc1-test', 5, 10_000, 10_000_000);
    const rl2 = await checkSlidingWindowLimit(brokenKv, 'bc1-test', 5, 10_000, 10_000_500);
    expect(rl1.allowed).toBe(true);
    expect(rl2.allowed).toBe(true);
    expect(warnSpy).toHaveBeenCalledTimes(1); // throttled

    const h = await setupApp({ kv: brokenKv, skipInit: true });
    const health = await h.jsonReq('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.data.status).toBe('ok');
  });

  /* ========================================================================
     BC-2: createKvStore & AtomicCounterKvStore preserve native Redis/Memory incrWithTtl
     ======================================================================== */
  it('BC-2: does not wrap RedisKvStore/MemoryKvStore in AtomicCounterKvStore and delegates directly', async () => {
    const evalCalls: string[][] = [];
    const srv = await startTcpServer((sock) => {
      let acc = '';
      sock.on('data', (chunk) => {
        acc += chunk.toString('utf8');
        const { commands, rest } = parseRespCommands(acc);
        acc = rest;
        for (const cmd of commands) {
          evalCalls.push(cmd);
          if ((cmd[0] || '').toUpperCase() === 'EVAL') {
            sock.write(':42\r\n');
          } else {
            sock.write('+OK\r\n');
          }
        }
      });
    });
    cleanups.push(srv.close);

    const dbHandle = await createPgliteDb({ applySchema: true });
    cleanups.push(() => dbHandle.close());

    const redis = new RedisKvStore(`redis://127.0.0.1:${srv.port}/0`);
    cleanups.push(() => redis.close());
    const mem = new MemoryKvStore();

    expect(createKvStore(redis, undefined, dbHandle.db)).toBe(redis);
    expect(createKvStore(mem, undefined, dbHandle.db)).toBe(mem);

    // Even if wrapped directly in AtomicCounterKvStore, RedisKvStore delegates to native Lua EVAL
    const wrapped = new AtomicCounterKvStore(redis, dbHandle.db);
    const val = await wrapped.incrWithTtl('counter:bc2', 60, 1);
    expect(val).toBe(42);
    expect(evalCalls.some((c) => c[0]?.toUpperCase() === 'EVAL')).toBe(true);
    expect(evalCalls.some((c) => c[0]?.toUpperCase() === 'GET')).toBe(false);

    // Non-atomic ExternalKvBinding still gets wrapped in AtomicCounterKvStore and stays atomic
    const rawMap = new Map<string, string>();
    const extBinding: ExternalKvBinding = {
      get: async (k) => rawMap.get(k) ?? null,
      put: async (k, v) => { rawMap.set(k, v); },
      delete: async (k) => { rawMap.delete(k); },
    };
    const extStore = createKvStore(extBinding, undefined, dbHandle.db);
    expect(extStore).toBeInstanceOf(AtomicCounterKvStore);
    const vals = await Promise.all(Array.from({ length: 10 }, () => extStore.incrWithTtl('ext-c', 60)));
    expect(vals.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  /* ========================================================================
     BC-3: Email verification purpose enforcement, atomic consume, bind auth,
           hourly cap, banned reset check, lockout, async reset send
     ======================================================================== */
  it('BC-3: enforces initialized, bind auth, hourly cap, purpose isolation, atomic single-use consume, banned reset block & async reset dispatch', async () => {
    // 1. Uninitialized site rejects /auth/email/send
    const uninit = await setupApp({ skipInit: true });
    const uninitSend = await uninit.jsonReq('/api/auth/email/send', {
      body: { email: 'a@example.test', purpose: 'register' },
    });
    expect(uninitSend.status).toBe(403);
    expect(uninitSend.body.error.code).toBe(ERROR_CODES.NOT_INITIALIZED);

    // 2. Initialized site tests
    const h = await setupApp();
    expect(
      (await h.jsonReq('/api/admin/config', {
        method: 'PUT',
        cookie: h.adminCookie,
        body: { registrationMode: 'email' },
      })).status,
    ).toBe(200);

    // Unauthenticated purpose='bind' rejected 401 (no 409 enumeration)
    const unauthBind = await h.jsonReq('/api/auth/email/send', {
      body: { email: 'probe@example.test', purpose: 'bind' },
    });
    expect(unauthBind.status).toBe(401);

    // Send register code for alice@example.test
    const sendReg = await h.jsonReq('/api/auth/email/send', {
      body: { email: 'alice@example.test', purpose: 'register' },
    });
    expect(sendReg.status).toBe(200);
    const regCode = /\d{6}/.exec(h.mailSender.sent.at(-1)!.text)![0];

    // Cross-purpose misuse: register code cannot be used for reset-password or bind
    const crossReset = await h.jsonReq('/api/auth/email/reset-password', {
      body: { email: 'alice@example.test', code: regCode, newPassword: 'NewPassword123!' },
    });
    expect(crossReset.status).toBe(400);

    const crossBind = await h.jsonReq('/api/auth/email/bind', {
      cookie: h.adminCookie,
      body: { email: 'alice@example.test', code: regCode },
    });
    expect(crossBind.status).toBe(400);

    // Register alice legitimately with the register code
    const regRes = await h.jsonReq('/api/auth/register', {
      body: {
        nickname: 'AliceBC3',
        email: 'alice@example.test',
        emailCode: regCode,
        password: 'AlicePassword123!',
      },
    });
    expect(regRes.status).toBe(200);
    const aliceId = regRes.body.data.user.id as string;
    const aliceCookie = extractCookie(regRes.res, 'cardien_session');

    // Replay of consumed register code fails
    const replayReg = await h.jsonReq('/api/auth/register', {
      body: {
        nickname: 'AliceBC3Dup',
        email: 'alice2@example.test',
        emailCode: regCode,
        password: 'AlicePassword123!',
      },
    });
    expect(replayReg.status).toBe(400);

    // Hourly per-email cap (5 sends/hour -> 6th blocked 429)
    for (let i = 0; i < 5; i += 1) {
      const r = await h.jsonReq('/api/auth/email/send', {
        ip: `198.51.100.${i + 10}`,
        body: { email: 'captest@example.test', purpose: 'register' },
      });
      expect(r.status).toBe(200);
      h.nowRef.ms += 65_000; // advance past resend cooldown
    }
    const sixth = await h.jsonReq('/api/auth/email/send', {
      ip: '198.51.100.99',
      body: { email: 'captest@example.test', purpose: 'register' },
    });
    expect(sixth.status).toBe(429);

    // Bind code cannot be reused for register
    const sendBind = await h.jsonReq('/api/auth/email/send', {
      cookie: aliceCookie,
      body: { email: 'alice-new@example.test', purpose: 'bind' },
    });
    expect(sendBind.status).toBe(200);
    const bindCode = /\d{6}/.exec(h.mailSender.sent.at(-1)!.text)![0];
    const bindAsReg = await h.jsonReq('/api/auth/register', {
      body: {
        nickname: 'StealBind',
        email: 'alice-new@example.test',
        emailCode: bindCode,
        password: 'Password123!',
      },
    });
    expect(bindAsReg.status).toBe(400);

    // Concurrent bind replay: only ONE succeeds
    const [b1, b2] = await Promise.all([
      h.jsonReq('/api/auth/email/bind', {
        cookie: aliceCookie,
        body: { email: 'alice-new@example.test', code: bindCode },
      }),
      h.jsonReq('/api/auth/email/bind', {
        cookie: aliceCookie,
        body: { email: 'alice-new@example.test', code: bindCode },
      }),
    ]);
    expect([b1.status, b2.status].sort()).toEqual([200, 400]);

    // Reset mail is dispatched asynchronously via waitUntil/scheduleBackground and does NOT 503 on SMTP error
    h.nowRef.ms += 120_000;
    const sendSpy = vi.spyOn(h.mailSender, 'send').mockRejectedValueOnce(new MailDeliveryError('SMTP boom'));
    const tasksBefore = h.waitUntilTasks.length;
    const resetSendFail = await h.jsonReq('/api/auth/email/send', {
      body: { email: 'alice-new@example.test', purpose: 'reset' },
    });
    expect(resetSendFail.status).toBe(200);
    expect(h.waitUntilTasks.length).toBeGreaterThan(tasksBefore);
    await Promise.all(h.waitUntilTasks);
    sendSpy.mockRestore();

    // Banned user cannot reset password via email (neither send nor reset-password)
    h.nowRef.ms += 120_000;
    const sentCountBefore = h.mailSender.sent.length;
    const resetSendOk = await h.jsonReq('/api/auth/email/send', {
      body: { email: 'alice-new@example.test', purpose: 'reset' },
    });
    expect(resetSendOk.status).toBe(200);
    await Promise.all(h.waitUntilTasks);
    expect(h.mailSender.sent.length).toBe(sentCountBefore + 1);
    const resetCode = /\d{6}/.exec(h.mailSender.sent.at(-1)!.text)![0];

    // Ban alice -> reset-password with valid code must fail
    await h.db
      .update(users)
      .set({ isBanned: true, bannedUntil: null })
      .where(eq(users.id, aliceId));
    const bannedReset = await h.jsonReq('/api/auth/email/reset-password', {
      ip: '198.51.100.77',
      body: { email: 'alice-new@example.test', code: resetCode, newPassword: 'HackedPassword123!' },
    });
    expect(bannedReset.status).toBe(400);

    // Repeated failures on reset-password trigger auth_lockout (429)
    let hit429 = false;
    for (let i = 0; i < 6; i += 1) {
      const attempt = await h.jsonReq('/api/auth/email/reset-password', {
        ip: '198.51.100.77',
        body: { email: 'alice-new@example.test', code: '000000', newPassword: 'HackedPassword123!' },
      });
      if (attempt.status === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
  });

  /* ========================================================================
     BC-4 + BC-8 (oauth): State cookie CSRF, verified email only, reserved/forbidden
                          nickname/handle sanitization, timeout signal, session pruning,
                          expired-ban auto-clear on OAuth login
     ======================================================================== */
  it('BC-4 & BC-8 (oauth): enforces state cookie, verified email check, reserved/forbidden sanitization, fetch timeout, session cap & expired-ban clearing', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let oidcProfile: Record<string, unknown> = {
      sub: 'oidc-unverified-1',
      preferred_username: 'admin',
      name: '站长',
      email: 'unverified@example.test',
      email_verified: false,
    };
    let githubEmails: Array<{ email: string; primary: boolean; verified: boolean }> = [
      { email: 'unverified-gh@example.test', primary: true, verified: false },
    ];
    let githubSub = 1001;
    let simulateTimeout = false;

    const fetchFn: typeof fetch = async (input, init) => {
      signals.push(init?.signal ?? undefined);
      if (simulateTimeout) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://oidc.example.test/token' || url === 'https://github.com/login/oauth/access_token') {
        return new Response(JSON.stringify({ access_token: 'tok_abc' }), { status: 200 });
      }
      if (url === 'https://oidc.example.test/userinfo') {
        return new Response(JSON.stringify(oidcProfile), { status: 200 });
      }
      if (url === 'https://api.github.com/user') {
        return new Response(
          JSON.stringify({ id: githubSub, login: `gh_user_${githubSub}`, name: 'GH User', email: 'raw@example.test' }),
          { status: 200 },
        );
      }
      if (url === 'https://api.github.com/user/emails') {
        return new Response(JSON.stringify(githubEmails), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const h = await setupApp({
      fetchFn,
      env: {
        OAUTH_GITHUB_CLIENT_ID: 'gh_id',
        OAUTH_GITHUB_CLIENT_SECRET: 'gh_sec',
        OAUTH_OIDC_CLIENT_ID: 'oidc_id',
        OAUTH_OIDC_CLIENT_SECRET: 'oidc_sec',
        OAUTH_OIDC_AUTH_URL: 'https://oidc.example.test/auth',
        OAUTH_OIDC_TOKEN_URL: 'https://oidc.example.test/token',
        OAUTH_OIDC_USERINFO_URL: 'https://oidc.example.test/userinfo',
      },
    });

    await h.db.insert(forbiddenWords).values({
      id: 'fw_oauth_bad',
      word: '违禁测试词',
      action: 'block',
      isEnabled: true,
    });

    // 1. Login CSRF: missing state cookie is rejected 403
    const start1 = await h.app.request(`${ORIGIN}/api/auth/oauth/oidc/start?redirect=/me`, {
      headers: { 'EO-Connecting-IP': '203.0.113.10' },
    });
    expect(start1.status).toBe(302);
    const setCookies1 = getAllSetCookies(start1);
    expect(setCookies1.some((c) => c.includes('cardien_oauth_state=') && c.includes('HttpOnly') && c.includes('SameSite=Lax') && c.includes('Secure'))).toBe(true);
    const state1 = new URL(start1.headers.get('location')!).searchParams.get('state')!;
    const stateCookie1 = extractCookie(start1, 'cardien_oauth_state');

    const csrfNoCookie = await h.app.request(
      `${ORIGIN}/api/auth/oauth/oidc/callback?code=c1&state=${encodeURIComponent(state1)}`,
      { headers: { 'EO-Connecting-IP': '203.0.113.10' } },
    );
    expect(csrfNoCookie.status).toBe(403);

    const csrfWrongCookie = await h.app.request(
      `${ORIGIN}/api/auth/oauth/oidc/callback?code=c1&state=${encodeURIComponent(state1)}`,
      { headers: { 'EO-Connecting-IP': '203.0.113.10', Cookie: 'cardien_oauth_state=wrong' } },
    );
    expect(csrfWrongCookie.status).toBe(403);

    // 2. Valid state cookie succeeds; unverified email NOT stored as verified; reserved "站长"/"admin" sanitized
    const cb1 = await h.app.request(
      `${ORIGIN}/api/auth/oauth/oidc/callback?code=c1&state=${encodeURIComponent(state1)}`,
      { headers: { 'EO-Connecting-IP': '203.0.113.10', Cookie: stateCookie1 } },
    );
    expect(cb1.status).toBe(302);
    expect(extractCookie(cb1, 'cardien_session')).toContain('cardien_session=');
    // AbortSignal.timeout passed to token & userinfo fetches
    expect(signals.length).toBeGreaterThanOrEqual(2);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);

    const [created1] = await h.db.select().from(users).where(eq(users.role, 'user')).limit(1);
    expect(created1).toBeTruthy();
    expect(created1!.name).not.toBe('站长');
    expect(created1!.username).not.toBe('admin');
    expect(created1!.email).toBeNull();
    expect(created1!.emailVerified).toBe(false);

    // 3. OIDC with email_verified: true AND forbidden nickname -> emailVerified=true, nickname sanitized
    oidcProfile = {
      sub: 'oidc-verified-2',
      preferred_username: 'gooduser',
      name: '违禁测试词\u202E',
      email: 'verified@example.test',
      email_verified: true,
    };
    const start2 = await h.app.request(`${ORIGIN}/api/auth/oauth/oidc/start`, {
      headers: { 'EO-Connecting-IP': '203.0.113.10' },
    });
    const state2 = new URL(start2.headers.get('location')!).searchParams.get('state')!;
    const cb2 = await h.app.request(
      `${ORIGIN}/api/auth/oauth/oidc/callback?code=c2&state=${encodeURIComponent(state2)}`,
      { headers: { 'EO-Connecting-IP': '203.0.113.10', Cookie: extractCookie(start2, 'cardien_oauth_state') } },
    );
    expect(cb2.status).toBe(302);
    const [created2] = await h.db.select().from(users).where(eq(users.email, 'verified@example.test')).limit(1);
    expect(created2).toBeTruthy();
    expect(created2!.emailVerified).toBe(true);
    expect(created2!.name).not.toContain('违禁测试词');

    // 4. GitHub verified primary email from /user/emails
    githubSub = 2002;
    githubEmails = [
      { email: 'secondary@example.test', primary: false, verified: true },
      { email: 'primary-gh@example.test', primary: true, verified: true },
    ];
    const startGh = await h.app.request(`${ORIGIN}/api/auth/oauth/github/start`, {
      headers: { 'EO-Connecting-IP': '203.0.113.10' },
    });
    const stateGh = new URL(startGh.headers.get('location')!).searchParams.get('state')!;
    const cbGh = await h.app.request(
      `${ORIGIN}/api/auth/oauth/github/callback?code=gh1&state=${encodeURIComponent(stateGh)}`,
      { headers: { 'EO-Connecting-IP': '203.0.113.10', Cookie: extractCookie(startGh, 'cardien_oauth_state') } },
    );
    expect(cbGh.status).toBe(302);
    const [ghUser] = await h.db.select().from(users).where(eq(users.email, 'primary-gh@example.test')).limit(1);
    expect(ghUser).toBeTruthy();
    expect(ghUser!.emailVerified).toBe(true);

    // 5. BC-8: Expired ban cleared on OAuth login + BC-4: Sessions pruned to MAX_SESSIONS_PER_USER
    await h.db
      .update(users)
      .set({ isBanned: true, bannedUntil: new Date(h.nowRef.ms - 10_000) })
      .where(eq(users.id, ghUser!.id));

    for (let i = 0; i < MAX_SESSIONS_PER_USER + 3; i += 1) {
      h.nowRef.ms += 1_000;
      const st = await h.app.request(`${ORIGIN}/api/auth/oauth/github/start`, {
        headers: { 'EO-Connecting-IP': '203.0.113.10' },
      });
      const stVal = new URL(st.headers.get('location')!).searchParams.get('state')!;
      const cb = await h.app.request(
        `${ORIGIN}/api/auth/oauth/github/callback?code=gh_loop_${i}&state=${encodeURIComponent(stVal)}`,
        { headers: { 'EO-Connecting-IP': '203.0.113.10', Cookie: extractCookie(st, 'cardien_oauth_state') } },
      );
      expect(cb.status).toBe(302);
    }
    const [ghUserAfter] = await h.db.select().from(users).where(eq(users.id, ghUser!.id)).limit(1);
    expect(ghUserAfter!.isBanned).toBe(false);
    expect(ghUserAfter!.bannedUntil).toBeNull();

    const ghSessions = await h.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, ghUser!.id));
    expect(ghSessions.length).toBeLessThanOrEqual(MAX_SESSIONS_PER_USER);

    // 6. Upstream fetch timeout returns clean 502 error
    simulateTimeout = true;
    const stTimeout = await h.app.request(`${ORIGIN}/api/auth/oauth/github/start`, {
      headers: { 'EO-Connecting-IP': '203.0.113.10' },
    });
    const stTimeoutVal = new URL(stTimeout.headers.get('location')!).searchParams.get('state')!;
    const cbTimeout = await h.app.request(
      `${ORIGIN}/api/auth/oauth/github/callback?code=gh_to&state=${encodeURIComponent(stTimeoutVal)}`,
      { headers: { 'EO-Connecting-IP': '203.0.113.10', Cookie: extractCookie(stTimeout, 'cardien_oauth_state') } },
    );
    expect(cbTimeout.status).toBe(502);
  });

  /* ========================================================================
     BC-5 + FC-5: Cross-identifier login oracle fixed & verified email login
     ======================================================================== */
  it('BC-5 & FC-5: allows verified email login, rejects unverified email login, and eliminates @username <-> phone 429 oracle', async () => {
    expect(normalizeAccount('Alice.User@Example.TEST')).toMatchObject({
      isEmail: true,
      email: 'alice.user@example.test',
      valid: true,
    });
    expect(normalizeAccount('not-an-email@')).toMatchObject({ isEmail: false, valid: false });

    const h = await setupApp();
    const pwdHash = await hashPassword('SecretPass123!');
    const longEmail = `${'a'.repeat(55)}@subdomain.example.test`;
    await h.db.insert(users).values([
      {
        id: 'u_bc5_alice',
        username: 'bc5_alice',
        name: 'AliceBC5',
        phone: '13800138111',
        email: 'bc5.alice@example.test',
        emailVerified: true,
        passwordHash: pwdHash,
        role: 'user',
        permissions: DEFAULT_USER_PERMISSIONS,
      },
      {
        id: 'u_fc5_longmail',
        username: 'fc5_longmail',
        name: 'LongMailFC5',
        email: longEmail,
        emailVerified: true,
        passwordHash: pwdHash,
        role: 'user',
        permissions: DEFAULT_USER_PERMISSIONS,
      },
      {
        id: 'u_fc5_unverified',
        username: 'fc5_unver',
        name: 'UnverFC5',
        email: 'unver@example.test',
        emailVerified: false,
        passwordHash: pwdHash,
        role: 'user',
        permissions: DEFAULT_USER_PERMISSIONS,
      },
    ]);

    // FC-5: Verified email login works case-insensitively (including >64-char email matching AuthModal maxlength=255)
    const emailLoginOk = await h.jsonReq('/api/auth/login', {
      ip: '198.51.100.1',
      body: { account: 'BC5.ALICE@EXAMPLE.TEST', password: 'SecretPass123!' },
    });
    expect(emailLoginOk.status).toBe(200);
    expect(emailLoginOk.body.data.user.id).toBe('u_bc5_alice');

    const longEmailLoginOk = await h.jsonReq('/api/auth/login', {
      ip: '198.51.100.3',
      body: { account: longEmail.toUpperCase(), password: 'SecretPass123!' },
    });
    expect(longEmailLoginOk.status).toBe(200);
    expect(longEmailLoginOk.body.data.user.id).toBe('u_fc5_longmail');

    // FC-5: Unverified email cannot log in
    const unverifiedEmailLogin = await h.jsonReq('/api/auth/login', {
      ip: '198.51.100.2',
      body: { account: 'unver@example.test', password: 'SecretPass123!' },
    });
    expect(unverifiedEmailLogin.status).toBe(401);

    // BC-5: Lock @bc5_alice from attackerIp via 10 failed attempts
    const attackerIp = '198.51.100.200';
    for (let i = 0; i < 10; i += 1) {
      await h.jsonReq('/api/auth/login', {
        ip: attackerIp,
        body: { account: 'bc5_alice', password: `WrongPass${i}!` },
      });
    }

    // Probing real linked phone & non-existent phone must BOTH return 401 (never 429 oracle),
    // and even supplying the REAL password on linked phone is blocked (401) while uid is locked!
    const probeRealWrong = await h.jsonReq('/api/auth/login', {
      ip: attackerIp,
      body: { account: '13800138111', password: 'WrongPassword!' },
    });
    const probeRealCorrect = await h.jsonReq('/api/auth/login', {
      ip: attackerIp,
      body: { account: '13800138111', password: 'SecretPass123!' },
    });
    const probeFake = await h.jsonReq('/api/auth/login', {
      ip: attackerIp,
      body: { account: '13900139999', password: 'WrongPassword!' },
    });
    expect(probeRealWrong.status).toBe(401);
    expect(probeRealCorrect.status).toBe(401);
    expect(probeFake.status).toBe(401);
    expect(probeRealWrong.body.error.code).toBe(ERROR_CODES.INVALID_CREDENTIALS);
    expect(probeFake.body.error.code).toBe(ERROR_CODES.INVALID_CREDENTIALS);
  });

  /* ========================================================================
     BC-6: POST /api/auth/profile rejects non-image mediaKind as avatarMediaId
     ======================================================================== */
  it('BC-6: rejects non-image approved public attachments as avatarMediaId', async () => {
    const h = await setupApp();
    const [ownerRow] = await h.db.select({ id: users.id }).from(users).where(eq(users.username, 'owner')).limit(1);
    await h.db.insert(mediaAssets).values([
      {
        id: 'med_pdf_bc6',
        uploaderId: ownerRow!.id,
        r2Key: 'approved/public/sample.pdf',
        sha256: '1'.repeat(64),
        mimeType: 'application/pdf',
        mediaKind: 'file',
        sizeBytes: 2048,
        visibility: 'public',
        status: 'approved',
      },
      {
        id: 'med_vid_bc6',
        uploaderId: ownerRow!.id,
        r2Key: 'approved/public/sample.mp4',
        sha256: '2'.repeat(64),
        mimeType: 'video/mp4',
        mediaKind: 'video',
        sizeBytes: 4096,
        visibility: 'public',
        status: 'approved',
      },
    ]);

    const pdfAvatar = await h.jsonReq('/api/auth/profile', {
      cookie: h.adminCookie,
      body: { avatarMediaId: 'med_pdf_bc6' },
    });
    expect(pdfAvatar.status).toBe(400);
    expect(pdfAvatar.body.error.code).toBe(ERROR_CODES.VALIDATION_ERROR);

    const vidAvatar = await h.jsonReq('/api/auth/profile', {
      cookie: h.adminCookie,
      body: { avatarMediaId: 'med_vid_bc6' },
    });
    expect(vidAvatar.status).toBe(400);
    expect(vidAvatar.body.error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
  });

  /* ========================================================================
     BC-7: Graceful shutdown awaits server.close() and closes RedisKvStore
     ======================================================================== */
  it('BC-7: prod-server.ts and local-dev.ts await server.close() before closing DB and RedisKvStore', () => {
    const prodSrc = readFileSync(resolve(process.cwd(), 'server/prod-server.ts'), 'utf8');
    const devSrc = readFileSync(resolve(process.cwd(), 'server/local-dev.ts'), 'utf8');
    for (const src of [prodSrc, devSrc]) {
      const shutdownStart = src.indexOf('const shutdown =');
      expect(shutdownStart).toBeGreaterThan(0);
      const shutdownSrc = src.slice(shutdownStart);
      expect(shutdownSrc).toMatch(/await\s+new\s+Promise<void>\s*\(\s*\(resolve\)\s*=>\s*\{[\s\S]*?server\.close\(/);
      expect(shutdownSrc).toContain('redisKv.close()');
      const closeIdx = shutdownSrc.indexOf('server.close(');
      const flushIdx = shutdownSrc.indexOf('flushIpAccessLogs(');
      const dbCloseIdx = shutdownSrc.indexOf('dbHandle.close()');
      expect(closeIdx).toBeGreaterThan(0);
      expect(closeIdx).toBeLessThan(flushIdx);
      expect(flushIdx).toBeLessThan(dbCloseIdx);
    }
  });

  /* ========================================================================
     BC-8 + PLG-BE-6 + BC-9: Expired timed bans across user-lookup, pinned (+v2.25/tags),
                             feedback, and bootstrap unreadMessages filtering banned senders
     ======================================================================== */
  it('BC-8, PLG-BE-6 & BC-9: handles expired timed bans cleanly across lookup/pinned/feedback/bootstrap and hydrates v2.25 pinned fields + tags', async () => {
    const h = await setupApp();
    const now = new Date(h.nowRef.ms);
    const past = new Date(h.nowRef.ms - 60_000);
    const future = new Date(h.nowRef.ms + 3_600_000);

    await h.db.insert(users).values([
      {
        id: 'u_exp_ban',
        username: 'expired_user',
        name: '已解封开发',
        passwordHash: 'unused',
        role: 'user',
        specialTitle: 'dev',
        isBanned: true,
        bannedUntil: past,
        permissions: DEFAULT_USER_PERMISSIONS,
        createdAt: now,
      },
      {
        id: 'u_act_ban',
        username: 'active_banned',
        name: '仍在封禁',
        passwordHash: 'unused',
        role: 'user',
        specialTitle: 'dev',
        isBanned: true,
        bannedUntil: future,
        permissions: DEFAULT_USER_PERMISSIONS,
        createdAt: now,
      },
      {
        id: 'u_normal_rcpt',
        username: 'normal_rcpt',
        name: '正常用户',
        passwordHash: 'unused',
        role: 'user',
        permissions: DEFAULT_USER_PERMISSIONS,
        createdAt: now,
      },
    ]);

    // 1. user-lookup: expired ban user found by username AND nickname; active banned excluded
    const exactExp = await findUsersByIdentifier(h.db, 'expired_user', { now });
    const nameExp = await findUsersByIdentifier(h.db, '已解封开发', { now });
    const exactAct = await findUsersByIdentifier(h.db, 'active_banned', { now });
    expect(exactExp.map((u) => u.id)).toEqual(['u_exp_ban']);
    expect(nameExp.map((u) => u.id)).toEqual(['u_exp_ban']);
    expect(exactAct).toEqual([]);

    const batchMap = await resolveUserIdentifiers(h.db, ['expired_user', '已解封开发', 'active_banned', '仍在封禁'], { now });
    expect(batchMap.get('expired_user')?.map((u) => u.id)).toEqual(['u_exp_ban']);
    expect(batchMap.get('已解封开发')?.map((u) => u.id)).toEqual(['u_exp_ban']);
    expect(batchMap.get('active_banned')).toEqual([]);
    expect(batchMap.get('仍在封禁')).toEqual([]);

    // 2. pinned.ts: expired ban user's pinned post & vote appear with v2.25 fields + hydrated tags
    await h.db.insert(blocks).values({
      id: 'blk_pin',
      slug: 'pin-blk',
      name: '置顶测试区',
      description: '',
      isAnonymous: false,
      isPrivate: false,
      sortOrder: 1,
      createdAt: now,
    });
    await h.db.insert(posts).values([
      {
        id: 'p_pin_exp',
        blockId: 'blk_pin',
        authorId: 'u_exp_ban',
        title: '过期封禁用户的置顶帖',
        slug: 'expired-pinned-slug',
        seriesName: '核心系列',
        tocEnabled: false,
        customSeo: { metaTitle: 'Pinned SEO Title', keywords: 'pin,v225' },
        content: '置顶内容',
        visibility: 'public',
        isPinned: true,
        status: 'published',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'p_pin_act',
        blockId: 'blk_pin',
        authorId: 'u_act_ban',
        title: '封禁中的置顶帖',
        content: '不应显示',
        visibility: 'public',
        isPinned: true,
        status: 'published',
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await h.db.insert(tags).values({ id: 'tag_p1', slug: 'rust', name: 'Rust', color: '#cc4400', postCount: 1 });
    await h.db.insert(postTags).values({ postId: 'p_pin_exp', tagId: 'tag_p1' });
    await h.db.insert(votes).values({
      id: 'v_pin_exp',
      postId: 'p_pin_exp',
      authorId: 'u_exp_ban',
      title: '过期封禁用户的投票',
      optionsJson: ['A', 'B'],
      createdAt: now,
    });
    await h.db.insert(pinnedItems).values({
      id: 'pi_vote_1',
      targetType: 'vote',
      targetId: 'v_pin_exp',
      createdAt: now,
    });

    const pinned = await listActivePinned(h.db, null, null, { now });
    const pinnedPost = pinned.find((item) => item.type === 'post' && item.id === 'p_pin_exp');
    expect(pinnedPost).toBeTruthy();
    if (pinnedPost && pinnedPost.type === 'post') {
      expect(pinnedPost.slug).toBe('expired-pinned-slug');
      expect(pinnedPost.seriesName).toBe('核心系列');
      expect(pinnedPost.tocEnabled).toBe(false);
      expect(pinnedPost.customSeo).toEqual({ metaTitle: 'Pinned SEO Title', keywords: 'pin,v225' });
      expect(pinnedPost.tags).toEqual([{ id: 'tag_p1', slug: 'rust', name: 'Rust', color: '#cc4400' }]);
    }
    expect(pinned.some((item) => item.type === 'post' && item.id === 'p_pin_act')).toBe(false);
    expect(pinned.some((item) => item.type === 'vote' && item.id === 'v_pin_exp')).toBe(true);

    // 3. feedback.ts: expired-ban dev receives feedback, active-ban dev does not
    const normalToken = randomToken();
    await h.db.insert(sessions).values({
      id: randomId('s'),
      userId: 'u_normal_rcpt',
      tokenHash: hashSessionToken(normalToken),
      expiresAt: new Date(h.nowRef.ms + 3_600_000),
      createdAt: now,
    });
    const normalCookie = `cardien_session=${normalToken}`;
    const fbRes = await h.jsonReq('/api/feedback', {
      cookie: normalCookie,
      body: { category: 'bug', title: '测试过期封禁开发接收反馈', content: '详细的反馈问题描述内容' },
    });
    expect(fbRes.status).toBe(201);
    const fbDms = await h.db.select({ recipientId: directMessages.recipientId }).from(directMessages);
    expect(fbDms.map((d) => d.recipientId)).toContain('u_exp_ban');
    expect(fbDms.map((d) => d.recipientId)).not.toContain('u_act_ban');

    // 4. BC-9: GET /api/bootstrap unreadMessages ignores banned senders, includes expired-ban senders
    await h.db.insert(directMessages).values([
      { id: 'dm_from_banned', senderId: 'u_act_ban', recipientId: 'u_normal_rcpt', content: 'ghost', isRead: false, createdAt: now },
      { id: 'dm_from_expired', senderId: 'u_exp_ban', recipientId: 'u_normal_rcpt', content: 'live', isRead: false, createdAt: now },
      { id: 'reply_1', senderId: 'u_normal_rcpt', recipientId: 'u_exp_ban', content: 'first', createdAt: future },
      { id: 'reply_2', senderId: 'u_normal_rcpt', recipientId: 'u_exp_ban', content: 'latest', createdAt: future },
    ]);
    const boot = await h.jsonReq('/api/bootstrap', { cookie: normalCookie });
    expect(boot.status).toBe(200);
    expect(boot.body.unreadMessages).toBe(1);
    const poll = await h.jsonReq('/api/messages/unread', { cookie: normalCookie });
    expect(poll.body.data).toEqual({ unreadMessages: 1, unreadNotifications: boot.body.unreadNotifications });
    const conversations = await h.jsonReq('/api/messages/conversations', { cookie: normalCookie });
    const { items } = conversations.body.data;
    expect(items).not.toContainEqual(expect.objectContaining({ peerId: 'u_act_ban' }));
    expect(items[0]).toMatchObject({ peerId: 'u_exp_ban', unreadCount: 1, lastMessage: 'latest', lastAt: future.toISOString() });
    expect(items[0]).not.toHaveProperty('peerRole');
    expect(items[0]).not.toHaveProperty('peerUsername');
  });

  /* ========================================================================
     BC-10 + VBE-1 / FC-3: login-wall allows /api/post?slug=..., /api/upload/local-public/*
                           under soft wall, and /api/newsletter/unsubscribe & confirm under soft/hard
     ======================================================================== */
  it('BC-10 & VBE-1: login wall allows slugged post & local-public media in soft mode and newsletter confirm/unsubscribe in soft & hard modes', async () => {
    // Unit checks for isSoftWallAllowedRequest
    expect(isSoftWallAllowedRequest('GET', new URL(`${ORIGIN}/api/post?slug=hello-world`))).toBe(true);
    expect(isSoftWallAllowedRequest('GET', new URL(`${ORIGIN}/api/post?id=123`))).toBe(true);
    expect(isSoftWallAllowedRequest('GET', new URL(`${ORIGIN}/api/post?limit=10`))).toBe(false);
    expect(isSoftWallAllowedRequest('GET', new URL(`${ORIGIN}/api/upload/local-public/approved/public/a.png`))).toBe(true);
    expect(isSoftWallAllowedRequest('HEAD', new URL(`${ORIGIN}/api/upload/local-public/approved/public/a.png`))).toBe(true);
    expect(isSoftWallAllowedRequest('GET', new URL(`${ORIGIN}/api/upload/local-public/approved/public/a.png?foo=1`))).toBe(false);
    expect(isSoftWallAllowedRequest('POST', new URL(`${ORIGIN}/api/upload/local-public/approved/public/a.png`))).toBe(false);

    // Integration under soft wall & hard wall
    const tmp = mkdtempSync(join(tmpdir(), 'cardien-bc10-'));
    cleanups.push(async () => rmSync(tmp, { recursive: true, force: true }));
    const localStorage = new LocalDiskStorageService({ rootDir: tmp, secret: 'bc10-local-secret-0123456789' });
    const h = await setupApp({ storage: localStorage });
    await h.db.insert(blocks).values({
      id: 'b_soft',
      slug: 'soft-blk',
      name: '公开区',
      description: '',
      isAnonymous: false,
      isPrivate: false,
      sortOrder: 1,
    });
    const [ownerRow] = await h.db.select({ id: users.id }).from(users).where(eq(users.username, 'owner')).limit(1);
    await h.db.insert(posts).values({
      id: 'p_soft_slug',
      blockId: 'b_soft',
      authorId: ownerRow!.id,
      title: 'Slug 帖子',
      slug: 'soft-wall-slug',
      content: '正文内容',
      visibility: 'public',
      status: 'published',
    });

    // Enable soft wall
    expect((await h.jsonReq('/api/admin/config', { method: 'PUT', cookie: h.adminCookie, body: { loginWall: 'soft' } })).status).toBe(200);
    const guestSlug = await h.jsonReq('/api/post?slug=soft-wall-slug');
    expect(guestSlug.status).toBe(200);
    expect(guestSlug.body.data.post.slug).toBe('soft-wall-slug');

    // Local public media allowed under soft wall (404 missing file, NOT 401 LOGIN_WALL_REQUIRED)
    const guestPublicMedia = await h.app.request(`${ORIGIN}/api/upload/local-public/approved/public/missing.png`, {
      headers: { 'EO-Connecting-IP': '203.0.113.10' },
    });
    expect(guestPublicMedia.status).toBe(404);

    // Enable hard wall -> unsubscribe & confirm still allowed without login
    expect((await h.jsonReq('/api/admin/config', { method: 'PUT', cookie: h.adminCookie, body: { loginWall: 'hard' } })).status).toBe(200);
    const unsubHard = await h.app.request(`${ORIGIN}/api/newsletter/unsubscribe?token=some-token-123456`, {
      headers: { 'EO-Connecting-IP': '203.0.113.10' },
    });
    expect(unsubHard.status).toBe(200);
    const confirmHard = await h.app.request(`${ORIGIN}/api/newsletter/confirm?token=some-token-123456`, {
      headers: { 'EO-Connecting-IP': '203.0.113.10' },
    });
    expect(confirmHard.status).toBe(400); // invalid token, NOT 401 LOGIN_WALL_REQUIRED
  });

  /* ========================================================================
     BC-11: Newsletter double opt-in (confirmToken) & userId ownership protection
     ======================================================================== */
  it('BC-11: uses double opt-in pending -> confirm -> active and never overwrites userId from non-owner', async () => {
    const h = await setupApp();
    const [ownerRow] = await h.db.select({ id: users.id }).from(users).where(eq(users.username, 'owner')).limit(1);
    await h.db
      .update(users)
      .set({ email: 'owner@example.test', emailVerified: true })
      .where(eq(users.id, ownerRow!.id));

    // 1. Authenticated owner subscribes -> starts pending with confirmToken, binds owner userId
    const sub1 = await h.jsonReq('/api/newsletter/subscribe', {
      cookie: h.adminCookie,
      body: { email: 'owner@example.test' },
    });
    expect(sub1.status).toBe(200);
    expect(sub1.body.data.subscribed).toBe(true);
    expect(sub1.body.data.pending).toBe(true);
    expect(sub1.body.data.email).toBe('owner@example.test');

    const [rowPending] = await h.db
      .select()
      .from(emailSubscriptions)
      .where(eq(emailSubscriptions.email, 'owner@example.test'))
      .limit(1);
    expect(rowPending!.status).toBe('pending');
    expect(rowPending!.userId).toBe(ownerRow!.id);
    expect(rowPending!.confirmToken).toBeTruthy();

    // Confirm mail sent containing confirm URL
    const confirmMail = h.mailSender.sent.at(-1)!;
    expect(confirmMail.text).toContain('/api/newsletter/confirm?token=');

    // 2. Confirm via GET /api/newsletter/confirm
    const confirmRes = await h.app.request(
      `${ORIGIN}/api/newsletter/confirm?token=${encodeURIComponent(rowPending!.confirmToken!)}`,
      { headers: { 'EO-Connecting-IP': '203.0.113.10' } },
    );
    expect(confirmRes.status).toBe(200);

    const [rowActive] = await h.db
      .select()
      .from(emailSubscriptions)
      .where(eq(emailSubscriptions.email, 'owner@example.test'))
      .limit(1);
    expect(rowActive!.status).toBe('active');
    expect(rowActive!.confirmToken).toBeNull();

    // 3. Unauthenticated re-submission for active email sends NO spam and keeps userId intact
    const sentBefore = h.mailSender.sent.length;
    const unauthActive = await h.jsonReq('/api/newsletter/subscribe', {
      body: { email: 'owner@example.test' },
    });
    expect(unauthActive.status).toBe(200);
    expect(h.mailSender.sent.length).toBe(sentBefore);
    const [rowStillOwned] = await h.db
      .select()
      .from(emailSubscriptions)
      .where(eq(emailSubscriptions.email, 'owner@example.test'))
      .limit(1);
    expect(rowStillOwned!.userId).toBe(ownerRow!.id);

    // 4. After unsubscribe, unauthenticated subscribe sets pending (not active) and does NOT clear userId
    await h.jsonReq('/api/newsletter/unsubscribe', { body: { token: rowActive!.unsubscribeToken } });
    const unauthResub = await h.jsonReq('/api/newsletter/subscribe', {
      body: { email: 'owner@example.test' },
    });
    expect(unauthResub.status).toBe(200);
    const [rowAfterResub] = await h.db
      .select()
      .from(emailSubscriptions)
      .where(eq(emailSubscriptions.email, 'owner@example.test'))
      .limit(1);
    expect(rowAfterResub!.status).toBe('pending');
    expect(rowAfterResub!.userId).toBe(ownerRow!.id);
  });

  /* ========================================================================
     BC-12: SmtpMailSender connect/STARTTLS timeout & refuses cleartext AUTH on non-loopback
     ======================================================================== */
  it('BC-12: enforces SMTP connect/STARTTLS timeouts and refuses cleartext AUTH PLAIN on non-loopback hosts', async () => {
    const receivedLines: string[] = [];
    const smtpServer = await startTcpServer((sock) => {
      sock.write('220 mock.smtp.test ESMTP\r\n');
      sock.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        receivedLines.push(text);
        if (/^EHLO/i.test(text)) {
          // Deliberately omit STARTTLS!
          sock.write('250-mock.smtp.test\r\n250 AUTH PLAIN\r\n');
        } else if (/^AUTH PLAIN/i.test(text)) {
          sock.write('235 Auth ok\r\n');
        } else if (/^MAIL FROM/i.test(text) || /^RCPT TO/i.test(text)) {
          sock.write('250 OK\r\n');
        } else if (/^DATA/i.test(text)) {
          sock.write('354 End with .\r\n');
        } else if (text.includes('\r\n.\r\n')) {
          sock.write('250 Queued\r\n');
        } else if (/^QUIT/i.test(text)) {
          sock.write('221 Bye\r\n');
        }
      });
    });
    cleanups.push(smtpServer.close);

    // 1. Non-loopback host without STARTTLS refuses cleartext AUTH PLAIN and never sends credentials
    const realCreateConn: typeof net.createConnection = net.createConnection.bind(net);
    const connSpy = vi.spyOn(net, 'createConnection').mockImplementation(((...args: any[]) => {
      const opts = args[0];
      if (opts && typeof opts === 'object' && opts.host === 'smtp.remote.test') {
        return realCreateConn({ host: '127.0.0.1', port: smtpServer.port });
      }
      return (realCreateConn as (...a: any[]) => net.Socket)(...args);
    }) as any);

    const remoteSender = new SmtpMailSender({
      host: 'smtp.remote.test',
      port: smtpServer.port,
      secure: false,
      user: 'secret-user',
      pass: 'secret-pass',
      from: 'noreply@example.test',
      timeoutMs: 500,
    });
    await expect(
      remoteSender.send({ to: 'u@example.test', subject: 'hi', text: 'body' }),
    ).rejects.toThrow(MailDeliveryError);
    expect(receivedLines.join('\n')).not.toContain('AUTH PLAIN');
    connSpy.mockRestore();

    // 2. Loopback host allows cleartext AUTH PLAIN
    const loopbackSender = new SmtpMailSender({
      host: '127.0.0.1',
      port: smtpServer.port,
      secure: false,
      user: 'local-user',
      pass: 'local-pass',
      from: 'noreply@example.test',
      timeoutMs: 1000,
    });
    const okRes = await loopbackSender.send({ to: 'u@example.test', subject: 'hi', text: 'body' });
    expect(okRes.accepted).toBe(true);

    // 3. STARTTLS handshake stall times out cleanly
    const stallTlsServer = await startTcpServer((sock) => {
      sock.write('220 stall.smtp.test ESMTP\r\n');
      sock.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        if (/^EHLO/i.test(text)) {
          sock.write('250-stall.smtp.test\r\n250 STARTTLS\r\n');
        } else if (/^STARTTLS/i.test(text)) {
          sock.write('220 Go ahead\r\n');
          // Never complete TLS ServerHello -> triggers STARTTLS timeout
        }
      });
    });
    cleanups.push(stallTlsServer.close);

    const stallSender = new SmtpMailSender({
      host: '127.0.0.1',
      port: stallTlsServer.port,
      secure: false,
      from: 'noreply@example.test',
      timeoutMs: 150,
    });
    await expect(
      stallSender.send({ to: 'u@example.test', subject: 'hi', text: 'body' }),
    ).rejects.toThrow(/STARTTLS.*超时/);
  });

  /* ========================================================================
     BC-13 + INF-5: compressMiddleware skips local-public, local-private & notifications
     ======================================================================== */
  it('BC-13 & INF-5: skips gzip compression on /api/upload/local-public/, /api/upload/local-private/, and /api/notifications', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cardien-bc13-'));
    cleanups.push(async () => rmSync(tmp, { recursive: true, force: true }));
    const localStorage = new LocalDiskStorageService({ rootDir: tmp, secret: 'bc13-local-secret-0123456789' });
    const h = await setupApp({ storage: localStorage });

    const bigText = Buffer.from('Compressible local media payload line.\n'.repeat(200), 'utf8');
    const sha = createHash('sha256').update(bigText).digest('hex');

    // Upload a public text file and a private text file
    for (const visibility of ['public', 'private'] as const) {
      const pre = await h.jsonReq('/api/upload/presign', {
        cookie: h.adminCookie,
        body: {
          sha256: sha,
          sizeBytes: bigText.byteLength,
          mimeType: 'text/plain',
          visibility,
          purpose: 'attachment',
          filename: `note-${visibility}.txt`,
        },
      });
      expect(pre.status).toBe(200);
      const putRes = await h.app.request(ORIGIN + pre.body.data.uploadUrl, {
        method: 'PUT',
        headers: {
          Origin: ORIGIN,
          'Sec-Fetch-Site': 'same-origin',
          'EO-Connecting-IP': '203.0.113.10',
          'Content-Type': 'text/plain',
        },
        body: bigText,
      });
      expect(putRes.status).toBe(200);
      const comp = await h.jsonReq('/api/upload/complete', {
        cookie: h.adminCookie,
        body: { mediaId: pre.body.data.mediaId },
      });
      expect(comp.status).toBe(200);

      let fetchPath = comp.body.data.url as string;
      if (visibility === 'private') {
        const priv = await h.jsonReq(`/api/upload/private/${pre.body.data.mediaId}`, {
          cookie: h.adminCookie,
        });
        expect(priv.status).toBe(200);
        fetchPath = priv.body.data.url as string;
      }
      const dl = await h.app.request(ORIGIN + fetchPath, {
        headers: {
          'EO-Connecting-IP': '203.0.113.10',
          'Accept-Encoding': 'gzip, deflate',
        },
      });
      expect(dl.status).toBe(200);
      expect(dl.headers.get('content-encoding')).toBeNull();
    }

    // /api/notifications must also skip compression (BREACH)
    const notifRes = await h.app.request(`${ORIGIN}/api/notifications`, {
      headers: {
        Cookie: h.adminCookie,
        'EO-Connecting-IP': '203.0.113.10',
        'Accept-Encoding': 'gzip, deflate',
      },
    });
    expect(notifRes.status).toBe(200);
    expect(notifRes.headers.get('content-encoding')).toBeNull();
  });

  /* ========================================================================
     VBE-3: LOCAL_STORAGE_SECRET startup validation & no SETUP_TOKEN overloading
     ======================================================================== */
  it('VBE-3: requires dedicated LOCAL_STORAGE_SECRET >= 16 chars in production local storage and stops overloading SETUP_TOKEN', async () => {
    // 1. Production + STORAGE_DRIVER=local + only SETUP_TOKEN -> fails validateStartupEnv & createApp throws
    const prodNoLocalSecret = parseEnv({
      NODE_ENV: 'production',
      SITE_ORIGIN: ORIGIN,
      SETUP_TOKEN,
      STORAGE_DRIVER: 'local',
    });
    const res1 = validateStartupEnv(prodNoLocalSecret, { initialized: true, hasSuperAdmin: true });
    expect(res1.ok).toBe(false);
    expect(res1.errors.join('\n')).toMatch(/LOCAL_STORAGE_SECRET/);

    const dbHandle = await createPgliteDb({ applySchema: true });
    cleanups.push(() => dbHandle.close());
    expect(() =>
      createApp({
        db: dbHandle.db,
        kv: new MemoryKvStore(),
        env: {
          NODE_ENV: 'production',
          SITE_ORIGIN: ORIGIN,
          SETUP_TOKEN,
          STORAGE_DRIVER: 'local',
        },
      }),
    ).toThrow(/LOCAL_STORAGE_SECRET/);

    // 2. Production + STORAGE_DRIVER=local + dedicated LOCAL_STORAGE_SECRET >= 16 -> passes
    const prodWithSecret = parseEnv({
      NODE_ENV: 'production',
      SITE_ORIGIN: ORIGIN,
      SETUP_TOKEN,
      STORAGE_DRIVER: 'local',
      LOCAL_STORAGE_SECRET: 'dedicated-local-secret-0123456789',
    });
    const res2 = validateStartupEnv(prodWithSecret, { initialized: true, hasSuperAdmin: true });
    expect(res2.ok).toBe(true);
    expect(res2.warnings.join('\n')).not.toMatch(/LOCAL_STORAGE_SECRET/);

    // 3. Reusing SETUP_TOKEN as LOCAL_STORAGE_SECRET emits a clear warning
    const prodReused = parseEnv({
      NODE_ENV: 'production',
      SITE_ORIGIN: ORIGIN,
      SETUP_TOKEN,
      STORAGE_DRIVER: 'local',
      LOCAL_STORAGE_SECRET: SETUP_TOKEN,
    });
    const res3 = validateStartupEnv(prodReused, { initialized: true, hasSuperAdmin: true });
    expect(res3.ok).toBe(true);
    expect(res3.warnings.join('\n')).toMatch(/LOCAL_STORAGE_SECRET/);

    // 4. Dev + STORAGE_DRIVER=local + REDIS_URL without LOCAL_STORAGE_SECRET -> warns
    const devRedis = parseEnv({
      NODE_ENV: 'development',
      STORAGE_DRIVER: 'local',
      REDIS_URL: 'redis://127.0.0.1:6379/0',
    });
    const res4 = validateStartupEnv(devRedis);
    expect(res4.ok).toBe(true);
    expect(res4.warnings.join('\n')).toMatch(/LOCAL_STORAGE_SECRET/);
  });
});
