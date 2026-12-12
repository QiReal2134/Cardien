import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { users } from '@server/db/schema';
import { hashPassword } from '@server/services/password';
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
  const kv = new MemoryKvStore({ now: () => clockMs });
  const app = createApp({
    db: dbHandle.db,
    kv,
    storage: new MemoryStorageService(),
    smsSender: { send: async () => ({}) },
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
    opts: { method?: string; body?: unknown; cookie?: string; ip?: string } = {}
  ): Promise<Response> {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { 'EO-Connecting-IP': opts.ip ?? '203.0.113.42' };
    if (method !== 'GET') {
      headers.Origin = ORIGIN;
      headers['Sec-Fetch-Site'] = 'same-origin';
      headers['Content-Type'] = 'application/json';
    }
    if (opts.cookie) headers.Cookie = opts.cookie;
    return app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  }

  async function createAndLoginUser(id: string, username: string, name: string): Promise<string> {
    const passwordHash = await hashPassword('Pass1234!');
    await dbHandle.db.insert(users).values({
      id,
      username,
      name,
      passwordHash,
      role: 'user',
    });
    const res = await req('/api/auth/login', {
      body: { account: username, password: 'Pass1234!' },
    });
    expect(res.status).toBe(200);
    return extractSessionCookie(res);
  }

  return {
    dbHandle,
    req,
    createAndLoginUser,
    close: () => dbHandle.close(),
  };
}

describe('Game (Level Devil) leaderboard & online 2P matchmaking APIs', () => {
  let h: Awaited<ReturnType<typeof createHarness>>;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(async () => {
    await h.close();
  });

  it('syncs campaign progress monotonically and ranks campaign leaderboard accurately', async () => {
    const cookieA = await h.createAndLoginUser('u_game_a', 'gamer_a', '玩家A');
    const cookieB = await h.createAndLoginUser('u_game_b', 'gamer_b', '玩家B');

    const syncA1 = await h.req('/api/game/progress', {
      cookie: cookieA,
      body: { completed: [0, 1, 2], keys: ['1-1'], totalDeaths: 12, playSeconds: 180 },
    });
    expect(syncA1.status).toBe(200);

    // Syncing a subset merges monotonically without losing earlier levels
    const syncA2 = await h.req('/api/game/progress', {
      cookie: cookieA,
      body: { completed: [3], keys: [], totalDeaths: 15, playSeconds: 210 },
    });
    const syncA2Body = (await syncA2.json()) as Envelope<{ completed: number[]; keys: string[] }>;
    expect(syncA2Body.success).toBe(true);
    expect(syncA2Body.data?.completed).toEqual([0, 1, 2, 3]);
    expect(syncA2Body.data?.keys).toEqual(['1-1']);

    // Player B finishes 4 levels too, with 1 key, but fewer deaths -> ranks #1
    const syncB = await h.req('/api/game/progress', {
      cookie: cookieB,
      body: { completed: [0, 1, 2, 3], keys: ['1-1'], totalDeaths: 5, playSeconds: 190 },
    });
    expect(syncB.status).toBe(200);

    const boardRes = await h.req('/api/game/leaderboard?mode=campaign&limit=10', { cookie: cookieA });
    expect(boardRes.status).toBe(200);
    const board = (await boardRes.json()) as Envelope<{
      items: Array<{ rank: number; userId: string; completedCount: number; totalDeaths: number }>;
      myStats: { rank: number | null; completedCount: number } | null;
    }>;
    expect(board.success).toBe(true);
    expect(board.data?.items.map((x) => x.userId)).toEqual(['u_game_b', 'u_game_a']);
    expect(board.data?.myStats?.rank).toBe(2);
    expect(board.data?.myStats?.completedCount).toBe(4);
  });

  it('pairs players in quick matchmaking, relays state, settles 5-point match and updates ELO', async () => {
    const cookie1 = await h.createAndLoginUser('u_vs_1', 'vs_p1', '红方');
    const cookie2 = await h.createAndLoginUser('u_vs_2', 'vs_p2', '棕方');
    const cookie3 = await h.createAndLoginUser('u_vs_3', 'vs_p3', '旁观者');

    const q1 = await h.req('/api/game/match/queue', { cookie: cookie1, body: {} });
    const q1Body = (await q1.json()) as Envelope<{ status: string; queuedCount: number }>;
    expect(q1Body.data?.status).toBe('queued');
    expect(q1Body.data?.queuedCount).toBe(1);

    const q2 = await h.req('/api/game/match/queue', { cookie: cookie2, body: {} });
    const q2Body = (await q2.json()) as Envelope<{
      status: string;
      match?: { matchId: string; mySlot: number; round: number };
    }>;
    expect(q2Body.data?.status).toBe('matched');
    const matchId = q2Body.data?.match?.matchId;
    expect(matchId).toBeTruthy();
    expect(q2Body.data?.match?.mySlot).toBe(1);

    // Member state sync succeeds; non-member state sync is rejected
    const syncMember = await h.req('/api/game/match/sync', {
      cookie: cookie1,
      body: {
        matchId,
        round: 1,
        x: 64,
        y: 120,
        vx: 40,
        vy: 0,
        facing: 1,
        dead: false,
        respawnDelay: 0,
        inputs: { left: false, right: true, jump: false, down: false },
      },
    });
    expect(((await syncMember.json()) as Envelope<{ ok: boolean }>).data?.ok).toBe(true);

    const syncOutsider = await h.req('/api/game/match/sync', {
      cookie: cookie3,
      body: {
        matchId,
        round: 1,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        facing: 1,
        dead: false,
        respawnDelay: 0,
        inputs: { left: false, right: false, jump: false, down: false },
      },
    });
    expect(((await syncOutsider.json()) as Envelope<{ ok: boolean }>).data?.ok).toBe(false);

    // P1 wins 5 rounds (5:1)
    for (let round = 1; round <= 6; round += 1) {
      const winnerCookie = round === 2 ? cookie2 : cookie1;
      const winRes = await h.req('/api/game/match/round-win', {
        cookie: winnerCookie,
        body: { matchId, round },
      });
      const winBody = (await winRes.json()) as Envelope<{ accepted: boolean; finished?: boolean }>;
      expect(winBody.data?.accepted).toBe(true);
      expect(Boolean(winBody.data?.finished)).toBe(round === 6);
    }

    // Verify versus leaderboard & recent match history
    const vsBoardRes = await h.req('/api/game/leaderboard?mode=versus&limit=10');
    const vsBoard = (await vsBoardRes.json()) as Envelope<{
      items: Array<{ userId: string; versusWins: number; versusLosses: number; versusRating: number }>;
    }>;
    expect(vsBoard.data?.items[0]?.userId).toBe('u_vs_1');
    expect(vsBoard.data?.items[0]?.versusWins).toBe(1);
    expect(vsBoard.data?.items[0]?.versusRating).toBeGreaterThan(1000);
    expect(vsBoard.data?.items[1]?.userId).toBe('u_vs_2');
    expect(vsBoard.data?.items[1]?.versusLosses).toBe(1);
    expect(vsBoard.data?.items[1]?.versusRating).toBeLessThan(1000);

    const lobbyRes = await h.req('/api/game/lobby');
    const lobby = (await lobbyRes.json()) as Envelope<{
      recentMatches: Array<{ p1Score: number; p2Score: number; winnerUserId: string }>;
    }>;
    expect(lobby.data?.recentMatches.length).toBe(1);
    expect(lobby.data?.recentMatches[0]?.p1Score).toBe(5);
    expect(lobby.data?.recentMatches[0]?.p2Score).toBe(1);
    expect(lobby.data?.recentMatches[0]?.winnerUserId).toBe('u_vs_1');
  });

  it('supports friend room create, join, and forfeit settlement', async () => {
    const cookie1 = await h.createAndLoginUser('u_rm_1', 'room_host', '房主');
    const cookie2 = await h.createAndLoginUser('u_rm_2', 'room_guest', '挑战者');

    const createRes = await h.req('/api/game/match/room', { cookie: cookie1, body: {} });
    const created = (await createRes.json()) as Envelope<{ code: string }>;
    expect(created.success).toBe(true);
    const code = created.data?.code ?? '';
    expect(code).toMatch(/^[A-Z0-9]{6}$/);

    const joinRes = await h.req('/api/game/match/room/join', {
      cookie: cookie2,
      body: { code },
    });
    const joined = (await joinRes.json()) as Envelope<{ match: { matchId: string } }>;
    expect(joined.success).toBe(true);
    const matchId = joined.data?.match.matchId;
    expect(matchId).toBeTruthy();

    // Host forfeits -> guest wins
    const leaveRes = await h.req('/api/game/match/leave', {
      cookie: cookie1,
      body: { matchId },
    });
    expect(((await leaveRes.json()) as Envelope<{ forfeited: boolean }>).data?.forfeited).toBe(true);

    const lobbyRes = await h.req('/api/game/lobby');
    const lobby = (await lobbyRes.json()) as Envelope<{
      recentMatches: Array<{ winnerUserId: string; finishReason: string }>;
    }>;
    expect(lobby.data?.recentMatches[0]?.winnerUserId).toBe('u_rm_2');
    expect(lobby.data?.recentMatches[0]?.finishReason).toBe('forfeit');
  });

  it('streams SSE match_found, peer_state, and round_start events without ETag buffering deadlock', async () => {
    const cookie1 = await h.createAndLoginUser('u_sse_1', 'sse_p1', '实时玩家1');
    const cookie2 = await h.createAndLoginUser('u_sse_2', 'sse_p2', '实时玩家2');

    const stream1Res = await h.req('/api/game/match/stream', { cookie: cookie1 });
    expect(stream1Res.status).toBe(200);
    expect(stream1Res.headers.get('content-type')).toContain('text/event-stream');
    expect(stream1Res.body).toBeTruthy();

    const stream2Res = await h.req('/api/game/match/stream', { cookie: cookie2 });
    expect(stream2Res.status).toBe(200);
    expect(stream2Res.body).toBeTruthy();

    const reader1 = stream1Res.body!.getReader();
    const reader2 = stream2Res.body!.getReader();
    const decoder = new TextDecoder();

    const readChunk = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      return decoder.decode(value);
    };

    // 1. Initial connected event flushes immediately (not buffered by ETag)
    expect(await readChunk(reader1)).toContain('event: connected');
    expect(await readChunk(reader2)).toContain('event: connected');

    // 2. P1 queues, P2 queues -> P1 immediately receives match_found via SSE
    await h.req('/api/game/match/queue', { cookie: cookie1, body: {} });
    const q2Res = await h.req('/api/game/match/queue', { cookie: cookie2, body: {} });
    const q2Body = (await q2Res.json()) as Envelope<{ match: { matchId: string } }>;
    const matchId = q2Body.data!.match.matchId;

    const p1Matched = await readChunk(reader1);
    expect(p1Matched).toContain('event: match_found');
    expect(p1Matched).toContain(matchId);

    const p2Matched = await readChunk(reader2);
    expect(p2Matched).toContain('event: match_found');
    expect(p2Matched).toContain(matchId);

    // 3. P1 syncs position -> P2 immediately receives peer_state via SSE
    await h.req('/api/game/match/sync', {
      cookie: cookie1,
      body: {
        matchId,
        round: 1,
        x: 123.5,
        y: 210,
        vx: 80,
        vy: -120,
        facing: 1,
        dead: false,
        respawnDelay: 0,
        inputs: { left: false, right: true, jump: true, down: false },
      },
    });
    const peerChunk = await readChunk(reader2);
    expect(peerChunk).toContain('event: peer_state');
    expect(peerChunk).toContain('"x":123.5');

    // 4. P1 wins round 1 -> both receive round_start via SSE
    await h.req('/api/game/match/round-win', {
      cookie: cookie1,
      body: { matchId, round: 1 },
    });
    expect(await readChunk(reader1)).toContain('event: round_start');
    expect(await readChunk(reader2)).toContain('event: round_start');

    await reader1.cancel();
    await reader2.cancel();
  });
});
