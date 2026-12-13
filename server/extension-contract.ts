import type { SiteConfig } from '../shared/constants';
import type { LevelInfo, CustomTitleBadge } from '../shared/levels';
import type { DbClient, DbExecutor, DbTransaction } from './db/client';
import type { PostPollJson } from './db/schema';
import type { CreatePostInput } from '../shared/schemas/post';
import type { PermInput } from '../shared/permissions';
import type { ForbiddenWordRule } from './services/moderation/ac-filter';

export class InviteConsumeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: 400 | 403 = 403,
  ) {
    super(message);
  }
}

export type PreflightInvite = (db: DbExecutor, config: SiteConfig, inviteCodeInput: string, nowMs: number) => Promise<InviteConsumeError | null>;
export type ConsumeInvite = (tx: DbTransaction, config: SiteConfig, inviteCodeInput: string, now: Date) => Promise<{ inviterId: string; usedInviteCode: string }>;

export interface BumpUserExpOptions {
  now?: Date;
  /** Optional levels flag from the caller's config snapshot. */
  levelsEnabled?: boolean;
  /** Optional extra check-in columns to update atomically in the same row lock. */
  checkinPatch?: {
    lastCheckinDate: string;
    checkinStreak: number;
    totalCheckins: number;
  };
}

export interface BumpUserExpResult extends LevelInfo {
  userId: string;
  nameColor: string;
  previousExp: number;
  previousLevel: number;
  leveledUp: boolean;
}

export interface SetUserExpLevelInput {
  exp?: number;
  level?: number;
  role?: 'user' | 'admin' | 'super_admin';
  now?: Date;
}


export type BumpExp = (tx: DbTransaction, userId: string, delta: number, options?: BumpUserExpOptions) => Promise<BumpUserExpResult | null>;
export type AwardExp = (db: DbClient, userId: string, delta: number, options?: BumpUserExpOptions) => Promise<BumpUserExpResult | null>;
export type SetExp = (tx: DbTransaction, userId: string, patch: SetUserExpLevelInput) => Promise<BumpUserExpResult | null>;
export type LoadTitles = (db: DbExecutor, ids: readonly (string | null | undefined)[]) => Promise<Map<string, CustomTitleBadge[]>>;
export type LoadUserTitles = (db: DbExecutor, id: string | null | undefined) => Promise<CustomTitleBadge[]>;

export type PreparePoll = (input: Pick<CreatePostInput, 'pollOptions' | 'pollExpiresAt' | 'pollMultiple'>,
  permissions: PermInput, rules: readonly ForbiddenWordRule[], nowMs: number) =>
  | { ok: false; status: 400 | 403 | 404; code: string; message: string; blockedWords?: string[] }
  | { ok: true; text?: string; hitReview: boolean; replaced: boolean; build: (title: string) => PostPollJson };
