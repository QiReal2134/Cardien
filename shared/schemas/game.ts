/* ==========================================================================
   Game Schemas · Level Devil 存档同步 / 排行榜 / 在线双人匹配与状态同步
   ========================================================================== */

import { z } from 'zod';

export const GAME_LEVEL_COUNT = 254;
export const GAME_VERSUS_RACE_COUNT = 14;
export const GAME_VERSUS_WIN_SCORE = 5;

export const gameLeaderboardQuerySchema = z.object({
  mode: z.enum(['campaign', 'versus']).default('campaign'),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export const gameProgressSyncSchema = z.object({
  completed: z
    .array(z.number().int().min(0).max(GAME_LEVEL_COUNT - 1))
    .max(GAME_LEVEL_COUNT)
    .default([]),
  keys: z
    .array(z.string().trim().min(1).max(32))
    .max(64)
    .default([]),
  totalDeaths: z.number().int().min(0).max(1_000_000).default(0),
  playSeconds: z.number().min(0).max(10_000_000).default(0),
});

export const gameJoinRoomSchema = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{4,8}$/, '房间码格式无效'),
});

// ICE candidates travel in the SDP, not as separate per-candidate HTTP requests.
export const gameMatchSignalSchema = z.object({
  matchId: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(64),
  type: z.enum(['offer', 'answer']),
  sdp: z.string().min(1).max(16_384),
});

export type GameMatchSignal = z.infer<typeof gameMatchSignalSchema>;

export interface GamePeerSession {
  matchId: string;
  sessionId: string;
  stunUrls: string[];
}

export const gameMatchStateSyncSchema = z.object({
  matchId: z.string().trim().min(1).max(64),
  round: z.number().int().min(1).max(99),
  x: z.number().finite().min(-2000).max(5000),
  y: z.number().finite().min(-2000).max(5000),
  vx: z.number().finite().min(-5000).max(5000).default(0),
  vy: z.number().finite().min(-5000).max(5000).default(0),
  facing: z.union([z.literal(-1), z.literal(1)]).default(1),
  dead: z.boolean().default(false),
  respawnDelay: z.number().finite().min(0).max(10).default(0),
  inputs: z.object({
    left: z.boolean().default(false),
    right: z.boolean().default(false),
    jump: z.boolean().default(false),
    down: z.boolean().default(false),
  }),
});

export type GameMatchState = z.infer<typeof gameMatchStateSyncSchema>;

export const gameMatchRoundWinSchema = z.object({
  matchId: z.string().trim().min(1).max(64),
  round: z.number().int().min(1).max(99),
});

export const gameMatchLeaveSchema = z.object({
  matchId: z.string().trim().min(1).max(64).optional(),
});
