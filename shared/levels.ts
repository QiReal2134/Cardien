/* ==========================================================================
   Levels & Titles · 等级经验（Lv1~Lv6）、共存称号（Lv1~Lv6 + Admin/dev）与签到日期工具
   ========================================================================== */

import { MAX_ATTACHMENT_SIZE_BYTES } from './constants';
import { DAILY_QUOTES } from './daily-quotes';
import { computeNameColor, isSiteOwner } from './permissions';

export { DAILY_QUOTES };

export const MIN_LEVEL = 1;
export const MAX_LEVEL = 6;
export const LEVEL_THRESHOLDS = [0, 50, 150, 350, 700, 1200] as const;

const ATTACHMENT_LIMIT_MB = [50, 100, 150, 200, 300, 400] as const;
const MB = 1024 ** 2;

export function getAttachmentSizeLimit(user?: { role?: string | null; level?: number | null } | null): number {
  if (isSiteOwner(user?.role)) return MAX_ATTACHMENT_SIZE_BYTES;
  return ATTACHMENT_LIMIT_MB[clampLevel(user?.level) - 1] * MB;
}

export function formatAttachmentSizeLimit(bytes: number): string {
  return bytes === 1024 * MB ? '1 GB' : `${bytes / MB} MB`;
}

export function formatUploadSizeError(limit: number, isImage: boolean): string {
  return `${isImage ? '单张图片' : '单文件'}不能超过 ${formatAttachmentSizeLimit(limit)}`;
}

export const SPECIAL_TITLE_VALUES = ['Admin', 'dev'] as const;
export type SpecialTitle = (typeof SPECIAL_TITLE_VALUES)[number];
export const SPECIAL_TITLES: ReadonlySet<string> = new Set<string>(SPECIAL_TITLE_VALUES);

export type LuckTier = '' | '大吉' | '中吉' | '小吉' | '平' | '末吉';

export const CHECKIN_BASE_EXP = 15;
export const CHECKIN_STREAK_STEP_EXP = 2;
export const CHECKIN_MAX_STREAK_BONUS_DAYS = 7;

export const POST_EXP_REWARD = 10;
export const COMMENT_EXP_REWARD = 5;

export const LEVEL_INVITE_QUOTAS: Readonly<Record<number, number>> = {
  1: 2,
  2: 5,
  3: 15,
  4: 30,
  5: 40,
  6: 70,
};
export const ADMIN_INVITE_QUOTA = 500;

export interface InviteQuotaInput {
  level?: number | null;
  role?: string | null;
  specialTitle?: string | null;
}

/**
 * Returns total invite quota for a user, or `null` for unlimited (dev / super_admin).
 */
export function getUserInviteQuota(input: InviteQuotaInput = {}): number | null {
  const role = input.role ?? 'user';
  const special = normalizeSpecialTitle(input.specialTitle);
  if (role === 'super_admin' || special === 'dev') {
    return null;
  }
  if (role === 'admin' || special === 'Admin') {
    return ADMIN_INVITE_QUOTA;
  }
  const lv = clampLevel(input.level);
  return LEVEL_INVITE_QUOTAS[lv] ?? 2;
}

const TZ_OFFSET_MS = 8 * 3600_000;

export function pickRandomDailyQuote(rng: () => number = Math.random): string {
  if (DAILY_QUOTES.length === 0) return '';
  const idx = Math.min(DAILY_QUOTES.length - 1, Math.max(0, Math.floor(rng() * DAILY_QUOTES.length)));
  return DAILY_QUOTES[idx] ?? DAILY_QUOTES[0] ?? '';
}

export function drawDailyLuck(rng: () => number = Math.random): number {
  return Math.min(100, Math.max(1, Math.floor(rng() * 100) + 1));
}

export function getLuckTier(luck: number | string | null | undefined): LuckTier {
  const v = Number(luck);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v >= 85) return '大吉';
  if (v >= 65) return '中吉';
  if (v >= 45) return '小吉';
  if (v >= 20) return '平';
  return '末吉';
}

export function clampLevel(raw: unknown): number {
  const n = Math.floor(Number(raw) || MIN_LEVEL);
  return Math.max(MIN_LEVEL, Math.min(MAX_LEVEL, n));
}

export function computeLevelFromExp(exp: unknown): number {
  const safeExp = Math.max(0, Math.floor(Number(exp) || 0));
  let level = MIN_LEVEL;
  for (let i = LEVEL_THRESHOLDS.length - 1; i >= 0; i -= 1) {
    if (safeExp >= LEVEL_THRESHOLDS[i]) {
      level = i + 1;
      break;
    }
  }
  return level;
}

export interface LevelInfo {
  level: number;
  exp: number;
  levelTitle: string;
  currentLevelExp: number;
  nextLevelExp: number;
  progressPct: number;
  isMax: boolean;
}

export function computeLevelInfo(exp: unknown, minLevel: number = MIN_LEVEL): LevelInfo {
  const safeExp = Math.max(0, Math.floor(Number(exp) || 0));
  const byExp = computeLevelFromExp(safeExp);
  const level = Math.max(byExp, clampLevel(minLevel));
  const currentLevelExp = LEVEL_THRESHOLDS[level - 1] ?? 0;
  const isMax = level >= MAX_LEVEL;
  const nextLevelExp = isMax ? currentLevelExp : (LEVEL_THRESHOLDS[level] ?? currentLevelExp);

  let progressPct = 100;
  if (!isMax && nextLevelExp > currentLevelExp) {
    const span = nextLevelExp - currentLevelExp;
    progressPct = Math.max(0, Math.min(100, Math.round(((safeExp - currentLevelExp) / span) * 100)));
  }

  return {
    level,
    exp: safeExp,
    levelTitle: `Lv${level}`,
    currentLevelExp,
    nextLevelExp,
    progressPct,
    isMax,
  };
}

export function normalizeSpecialTitle(raw: unknown): SpecialTitle | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const s = String(raw).trim();
  const lower = s.toLowerCase();
  if (lower === 'owner' || lower === 'ownner' || lower === 'dev') return 'dev';
  return SPECIAL_TITLES.has(s) ? (s as SpecialTitle) : null;
}

export interface UserTitleInput {
  level?: number | null;
  role?: string | null;
  specialTitle?: string | null;
  badge?: string | null;
  isBanned?: boolean | number | null;
}

export interface UserTitlesResult {
  level: number;
  levelTitle: string;
  specialTitle: SpecialTitle | null;
  titles: string[];
}

/** 管理员自建的称号徽标（名称 + 颜色），随作者信息一并透出 */
export interface CustomTitleBadge {
  id: string;
  name: string;
  color: string;
}

/**
 * 解析用户的双称号结构：等级称号 (Lv1~Lv6) 与特殊称号 (Admin / dev) 可共存
 */
export function resolveUserTitles(input: UserTitleInput = {}): UserTitlesResult {
  const { level = 1, role = 'user', specialTitle = null, badge = null } = input;
  const lv = clampLevel(level);
  const levelTitle = `Lv${lv}`;

  let resolvedSpecial: SpecialTitle | null = null;
  const explicit = normalizeSpecialTitle(specialTitle);
  if (explicit) {
    resolvedSpecial = explicit;
  } else if (role === 'super_admin') {
    resolvedSpecial = 'dev';
  } else if (role === 'admin') {
    resolvedSpecial = 'Admin';
  } else {
    const fromBadge = normalizeSpecialTitle(badge);
    if (fromBadge) resolvedSpecial = fromBadge;
  }

  const titles = resolvedSpecial ? [levelTitle, resolvedSpecial] : [levelTitle];
  return {
    level: lv,
    levelTitle,
    specialTitle: resolvedSpecial,
    titles,
  };
}

export function getShanghaiDateKey(nowMs: number = Date.now()): string {
  const d = new Date(nowMs + TZ_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function getShanghaiYesterdayKey(nowMs: number = Date.now()): string {
  return getShanghaiDateKey(nowMs - 86400_000);
}

export function computeCheckinExp(streak: unknown): number {
  const s = Math.max(1, Math.floor(Number(streak) || 1));
  const bonusDays = Math.min(s - 1, CHECKIN_MAX_STREAK_BONUS_DAYS);
  return CHECKIN_BASE_EXP + bonusDays * CHECKIN_STREAK_STEP_EXP;
}

export interface NextUserLevelState {
  exp: number;
  level: number;
  nameColor: string;
  levelInfo: LevelInfo;
}

/**
 * 纯函数计算加经验后的目标经验、等级与昵称色（供 PG 事务内单源原子更新，根治 P1-2）
 */
export function computeNextUserLevelState(
  currentExp: number,
  currentLevel: number,
  deltaExp: number,
  role: string | null | undefined = 'user',
): NextUserLevelState {
  const baseExp = Math.max(0, Math.floor(Number(currentExp) || 0));
  const safeDelta = Math.max(0, Math.floor(Number(deltaExp) || 0));
  const nextExp = baseExp + safeDelta;
  const levelInfo = computeLevelInfo(nextExp, clampLevel(currentLevel));
  const nameColor = computeNameColor(role, levelInfo.level);
  return {
    exp: levelInfo.exp,
    level: levelInfo.level,
    nameColor,
    levelInfo,
  };
}
