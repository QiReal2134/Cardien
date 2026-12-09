/* ==========================================================================
   Ban Duration & Effective Ban Status Helpers (Single Source of Truth)
   格式：NdayNhNmNs（例如 1day0h0m0s）
   ========================================================================== */

export function parseBanUntilMs(bannedUntil?: string | Date | null): number | null {
  if (bannedUntil === null || bannedUntil === undefined || bannedUntil === '') {
    return null;
  }
  const ms = bannedUntil instanceof Date ? bannedUntil.getTime() : new Date(bannedUntil).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 判断用户当前是否处于有效封禁状态：
 * - isBanned 为 false 时未封禁
 * - isBanned 为 true 且 bannedUntil 为空时为永久封禁
 * - isBanned 为 true 且 bannedUntil > nowMs 时为定时封禁中；否则已过期
 */
export function isEffectivelyBanned(
  isBanned: boolean | null | undefined,
  bannedUntil?: string | Date | null,
  nowMs: number = Date.now(),
): boolean {
  if (!isBanned) return false;
  const untilMs = parseBanUntilMs(bannedUntil);
  if (untilMs === null) return true;
  return untilMs > nowMs;
}

/**
 * 计算距离解封的剩余毫秒数；永久封禁或无效时间返回 null。
 */
export function getRemainingBanMs(
  bannedUntil?: string | Date | null,
  nowMs: number = Date.now(),
): number | null {
  const untilMs = parseBanUntilMs(bannedUntil);
  if (untilMs === null) return null;
  return Math.max(0, untilMs - nowMs);
}

/**
 * 格式化封禁剩余时长为 `NdayNhNmNs`
 */
export function formatBanDuration(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${days}day${hours}h${minutes}m${seconds}s`;
}

/**
 * 生成封禁状态标签：`Banned NdayNhNmNs` 或 `Banned (永久)`
 */
export function formatBannedLabel(
  isBanned: boolean | null | undefined,
  bannedUntil?: string | Date | null,
  nowMs: number = Date.now(),
): string | null {
  if (!isEffectivelyBanned(isBanned, bannedUntil, nowMs)) return null;
  const remainingMs = getRemainingBanMs(bannedUntil, nowMs);
  if (remainingMs === null) return 'Banned (永久)';
  return `Banned ${formatBanDuration(remainingMs)}`;
}
