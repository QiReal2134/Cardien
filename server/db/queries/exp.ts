/* ==========================================================================
   DB Queries · Atomic User EXP & Level Updates (Fixes CODE-REVIEW P1-2 & P1-9)
   Always runs inside a caller-provided Drizzle transaction (`tx`) using a
   row-level `FOR UPDATE` snapshot lock + single-source `@shared/levels` math.
   ========================================================================== */

import { eq } from 'drizzle-orm';
import {
  clampLevel,
  computeLevelInfo,
  computeNextUserLevelState,
  type LevelInfo,
} from '@shared/levels';
import { computeNameColor } from '@shared/permissions';
import type { DbClient, DbTransaction } from '../client.js';
import { users } from '../schema.js';

export interface BumpUserExpOptions {
  now?: Date;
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

/**
 * Atomically bumps a user's EXP, recomputing level and `nameColor` from a
 * locked row snapshot (`SELECT ... FOR UPDATE`) inside the active transaction.
 *
 * - Eliminates MySQL left-to-right SET evaluation bugs (CODE-REVIEW P1-2).
 * - Composes inside post/comment/checkin transactions (CODE-REVIEW P1-9).
 */
export async function bumpUserExp(
  tx: DbTransaction,
  userId: string,
  delta: number,
  options: BumpUserExpOptions = {},
): Promise<BumpUserExpResult | null> {
  const deltaInt = Math.floor(Number(delta) || 0);
  if (!userId || deltaInt <= 0) {
    return null;
  }

  const rows = await tx
    .select({
      id: users.id,
      role: users.role,
      exp: users.exp,
      level: users.level,
    })
    .from(users)
    .where(eq(users.id, userId))
    .for('update')
    .limit(1);

  const row = rows[0];
  if (!row) {
    return null;
  }

  const prevExp = Math.max(0, Number(row.exp ?? 0));
  const prevLevel = clampLevel(row.level ?? 1);
  const next = computeNextUserLevelState(prevExp, prevLevel, deltaInt, row.role);
  const now = options.now ?? new Date();

  await tx
    .update(users)
    .set({
      exp: next.exp,
      level: next.level,
      nameColor: next.nameColor,
      updatedAt: now,
      ...(options.checkinPatch
        ? {
            lastCheckinDate: options.checkinPatch.lastCheckinDate,
            checkinStreak: options.checkinPatch.checkinStreak,
            totalCheckins: options.checkinPatch.totalCheckins,
          }
        : {}),
    })
    .where(eq(users.id, userId));

  return {
    userId: row.id,
    ...next.levelInfo,
    nameColor: next.nameColor,
    previousExp: prevExp,
    previousLevel: prevLevel,
    leveledUp: next.level > prevLevel,
  };
}

/**
 * Convenience wrapper for standalone EXP awards when the caller does not
 * already hold an open transaction.
 */
export async function awardUserExp(
  db: DbClient,
  userId: string,
  delta: number,
  options: BumpUserExpOptions = {},
): Promise<BumpUserExpResult | null> {
  const deltaInt = Math.floor(Number(delta) || 0);
  if (!userId || deltaInt <= 0) {
    return null;
  }
  return db.transaction(async (tx) => bumpUserExp(tx, userId, deltaInt, options));
}

export interface SetUserExpLevelInput {
  exp?: number;
  level?: number;
  role?: 'user' | 'admin' | 'super_admin';
  now?: Date;
}

/**
 * Administrative override for setting a user's EXP / level / role consistently
 * inside a transaction while keeping `nameColor` synchronized.
 */
export async function setUserExpAndLevel(
  tx: DbTransaction,
  userId: string,
  patch: SetUserExpLevelInput,
): Promise<BumpUserExpResult | null> {
  const rows = await tx
    .select({
      id: users.id,
      role: users.role,
      exp: users.exp,
      level: users.level,
    })
    .from(users)
    .where(eq(users.id, userId))
    .for('update')
    .limit(1);

  const row = rows[0];
  if (!row) {
    return null;
  }

  const prevExp = Math.max(0, Number(row.exp ?? 0));
  const prevLevel = clampLevel(row.level ?? 1);
  const nextRole = patch.role ?? row.role;
  const targetExp = patch.exp !== undefined ? Math.max(0, Math.floor(Number(patch.exp) || 0)) : prevExp;
  const minLevel = patch.level !== undefined ? clampLevel(patch.level) : prevLevel;
  const levelInfo = computeLevelInfo(targetExp, minLevel);
  const nextNameColor = computeNameColor(nextRole, levelInfo.level);
  const now = patch.now ?? new Date();

  await tx
    .update(users)
    .set({
      exp: levelInfo.exp,
      level: levelInfo.level,
      role: nextRole,
      nameColor: nextNameColor,
      updatedAt: now,
    })
    .where(eq(users.id, userId));

  return {
    userId: row.id,
    ...levelInfo,
    nameColor: nextNameColor,
    previousExp: prevExp,
    previousLevel: prevLevel,
    leveledUp: levelInfo.level > prevLevel,
  };
}
