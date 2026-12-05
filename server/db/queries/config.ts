/* ==========================================================================
   DB Queries · Typed Site Config Loader & Updater (PostgreSQL JSONB)
   Includes v2.0 moderationMode, nightGuardWindow, loginWall, ReDoS-safe regex.
   ========================================================================== */

import { eq, sql } from 'drizzle-orm';
import {
  DEFAULT_MODERATION_MODE,
  DEFAULT_NIGHT_GUARD_WINDOW,
  DEFAULT_RECOMMEND_TYPE_BONUS,
  DEFAULT_RECOMMEND_WEIGHTS,
  DEFAULT_SITE_CONFIG,
  LOGIN_WALL_MODES,
  MODERATION_MODES,
  type LoginWallMode,
  type ModerationMode,
  type PosterSlide,
  type RecommendTypeBonus,
  type RecommendWeights,
  type SiteConfig,
} from '@shared/constants';
import type { DbExecutor } from '../client.js';
import { siteConfig } from '../schema.js';

export const SITE_CONFIG_KEY = 'site_config';

export {
  DEFAULT_RECOMMEND_WEIGHTS as DEFAULT_WEIGHTS,
  DEFAULT_RECOMMEND_TYPE_BONUS as DEFAULT_TYPE_BONUS,
  DEFAULT_SITE_CONFIG,
};
export type {
  LoginWallMode,
  ModerationMode,
  PosterSlide,
  RecommendTypeBonus,
  RecommendWeights,
  SiteConfig,
};

export interface SiteConfigRow {
  initialized: boolean;
  updatedAt: string;
  config: SiteConfig;
}

export type SiteConfigPatch = Partial<Omit<SiteConfig, 'recommendWeights' | 'recommendTypeBonus'>> & {
  recommendWeights?: Partial<RecommendWeights>;
  recommendTypeBonus?: Partial<RecommendTypeBonus>;
  /** Legacy v1.x single poster fields (auto-converted to posterSlides). */
  posterUrl?: string;
  posterLink?: string;
};

const CONTROL_OR_BIDI_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u202A-\u202E\u2066-\u2069]/g;
const NIGHT_GUARD_WINDOW_RE = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;

function sanitizeText(raw: unknown, singleLine = false): string {
  let out = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_OR_BIDI_RE, '');
  if (singleLine) {
    out = out.replace(/[\n\t]+/g, ' ').replace(/\s{2,}/g, ' ');
  }
  return out.trim();
}

function clampNum(val: unknown, fallback: number, min = 0, max = 1000): number {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, n);
}

export function normalizeWeights(raw: unknown): RecommendWeights {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    like: clampNum(src.like, DEFAULT_RECOMMEND_WEIGHTS.like),
    comment: clampNum(src.comment, DEFAULT_RECOMMEND_WEIGHTS.comment),
    follow: clampNum(src.follow, DEFAULT_RECOMMEND_WEIGHTS.follow),
    block: clampNum(src.block, DEFAULT_RECOMMEND_WEIGHTS.block),
    time: clampNum(src.time, DEFAULT_RECOMMEND_WEIGHTS.time),
    random: clampNum(src.random, DEFAULT_RECOMMEND_WEIGHTS.random),
  };
}

export function normalizeTypeBonus(raw: unknown): RecommendTypeBonus {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    post: clampNum(src.post, DEFAULT_RECOMMEND_TYPE_BONUS.post),
    confession: clampNum(src.confession, DEFAULT_RECOMMEND_TYPE_BONUS.confession),
    timeline: clampNum(src.timeline, DEFAULT_RECOMMEND_TYPE_BONUS.timeline),
    vote: clampNum(src.vote, DEFAULT_RECOMMEND_TYPE_BONUS.vote),
  };
}

/**
 * Validates studentIdPattern rejecting nested groups, quantified groups, backreferences,
 * lookarounds, and consecutive wildcard quantifiers to prevent ReDoS.
 */
export function sanitizeRegexPattern(raw: unknown, fallback: string = DEFAULT_SITE_CONFIG.studentIdPattern): string {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 120) return fallback;

  let depth = 0;
  let inCharClass = false;
  let prevWasQuantifier = false;
  let prevWasQuantifiedWildcard = false;
  let lastAtomWasWildcard = false;

  const resetAtomFlags = () => {
    prevWasQuantifier = false;
    prevWasQuantifiedWildcard = false;
    lastAtomWasWildcard = false;
  };

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\') {
      if (i + 1 >= s.length) return fallback;
      const next = s[i + 1];
      if (!inCharClass && next >= '1' && next <= '9') return fallback;
      i += 1;
      if (!inCharClass) resetAtomFlags();
      continue;
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        resetAtomFlags();
      }
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      resetAtomFlags();
      continue;
    }

    if (ch === '(') {
      if (s[i + 1] === '?' && (s[i + 2] === '=' || s[i + 2] === '!' || s[i + 2] === '<')) {
        return fallback;
      }
      depth += 1;
      if (depth > 1) return fallback;
      resetAtomFlags();
      continue;
    }

    if (ch === ')') {
      depth -= 1;
      if (depth < 0) return fallback;
      const next = s[i + 1];
      if (
        next === '*' ||
        next === '+' ||
        next === '?' ||
        (next === '{' && /^\{\d+(?:,\d*)?\}/.test(s.slice(i + 1)))
      ) {
        return fallback;
      }
      resetAtomFlags();
      continue;
    }

    let isQuantifier = false;
    if (ch === '*' || ch === '+' || ch === '?') {
      isQuantifier = true;
    } else if (ch === '{') {
      const m = /^\{\d+(?:,\d*)?\}/.exec(s.slice(i));
      if (m) {
        isQuantifier = true;
        i += m[0].length - 1;
      }
    }

    if (isQuantifier) {
      if (prevWasQuantifier) return fallback;
      if (lastAtomWasWildcard && prevWasQuantifiedWildcard) return fallback;
      prevWasQuantifier = true;
      prevWasQuantifiedWildcard = lastAtomWasWildcard;
      lastAtomWasWildcard = false;
      continue;
    }

    prevWasQuantifier = false;
    if (ch === '.') {
      lastAtomWasWildcard = true;
    } else {
      lastAtomWasWildcard = false;
      prevWasQuantifiedWildcard = false;
    }
  }

  if (depth !== 0 || inCharClass) return fallback;
  try {
    new RegExp(s);
    return s;
  } catch {
    return fallback;
  }
}

export function normalizeNightGuardWindow(raw: unknown): string {
  const s = String(raw ?? '').trim();
  return NIGHT_GUARD_WINDOW_RE.test(s) ? s : DEFAULT_NIGHT_GUARD_WINDOW;
}

function sanitizePosterUrl(raw: unknown, fallback = ''): string {
  const s = String(raw ?? '').trim().slice(0, 500);
  if (!s) return fallback;
  // Relative same-origin path only (block protocol-relative `//` and backslash `/\`)
  if (/^\/[^/\s\\]/.test(s)) return s;
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch {
    // ignore invalid URL
  }
  return fallback;
}

function normalizePosterSlides(rawSlides: unknown, legacyUrl: unknown, legacyLink: unknown): PosterSlide[] {
  if (Array.isArray(rawSlides)) {
    const out: PosterSlide[] = [];
    for (const item of rawSlides) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const url = sanitizePosterUrl(rec.url, '');
      if (!url) continue;
      const link = sanitizePosterUrl(rec.link, '');
      out.push({ url, link });
      if (out.length >= 10) break;
    }
    return out;
  }
  if (legacyUrl !== undefined && legacyUrl !== null) {
    const url = sanitizePosterUrl(legacyUrl, '');
    return url ? [{ url, link: sanitizePosterUrl(legacyLink, '') }] : [];
  }
  return DEFAULT_SITE_CONFIG.posterSlides.map((s) => ({ ...s }));
}

export function normalizeConfig(raw: unknown): SiteConfig {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

  const wallCandidate = String(src.loginWall ?? '');
  const loginWall: LoginWallMode = (LOGIN_WALL_MODES as readonly string[]).includes(wallCandidate)
    ? (wallCandidate as LoginWallMode)
    : 'hard'; // fail-closed default

  const modCandidate = String(src.moderationMode ?? '');
  const moderationMode: ModerationMode = (MODERATION_MODES as readonly string[]).includes(modCandidate)
    ? (modCandidate as ModerationMode)
    : DEFAULT_MODERATION_MODE;

  const siteTheme = src.siteTheme === 'dark' ? 'dark' : 'light';
  const perPageNum = Number(src.perPage);
  const perPage = [10, 20, 30, 50].includes(perPageNum) ? perPageNum : 20;

  const cleanName = sanitizeText(src.siteName ?? '', true);
  const cleanIntro =
    src.siteIntro !== undefined && src.siteIntro !== null
      ? sanitizeText(src.siteIntro, false)
      : DEFAULT_SITE_CONFIG.siteIntro;
  const cleanHint = sanitizeText(src.studentIdHint ?? '', true);
  const posterSlides = normalizePosterSlides(src.posterSlides, src.posterUrl, src.posterLink);

  return {
    siteName: (cleanName || DEFAULT_SITE_CONFIG.siteName).slice(0, 40),
    siteIntro: cleanIntro.slice(0, 160),
    siteTheme,
    loginWall,
    allowAnonymous: src.allowAnonymous !== false,
    perPage,
    posterEnabled: src.posterEnabled !== false,
    posterSlides,
    studentIdPattern: sanitizeRegexPattern(src.studentIdPattern, DEFAULT_SITE_CONFIG.studentIdPattern),
    studentIdHint: (cleanHint || DEFAULT_SITE_CONFIG.studentIdHint).slice(0, 120),
    archiveDays: Math.floor(clampNum(src.archiveDays, 365, 7, 3650)),
    moderationMode,
    nightGuardWindow: normalizeNightGuardWindow(src.nightGuardWindow),
    recommendWeights: normalizeWeights(src.recommendWeights),
    recommendTypeBonus: normalizeTypeBonus(src.recommendTypeBonus),
  };
}

export async function getSiteConfigRow(db: DbExecutor): Promise<SiteConfigRow> {
  const rows = await db
    .select({
      value: siteConfig.value,
      initialized: siteConfig.initialized,
      updatedAt: siteConfig.updatedAt,
    })
    .from(siteConfig)
    .where(eq(siteConfig.key, SITE_CONFIG_KEY))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return {
      initialized: false,
      updatedAt: '0',
      config: normalizeConfig(DEFAULT_SITE_CONFIG),
    };
  }

  const parsed =
    row.value && typeof row.value === 'object' && !Array.isArray(row.value)
      ? row.value
      : {};

  return {
    initialized: Boolean(row.initialized),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt ?? '0'),
    config: normalizeConfig(parsed),
  };
}

export async function saveSiteConfig(
  db: DbExecutor,
  partial: SiteConfigPatch,
  markInitialized = true,
): Promise<SiteConfigRow> {
  const current = await getSiteConfigRow(db);
  const normalizedPartial: SiteConfigPatch =
    partial && typeof partial === 'object' && !Array.isArray(partial) ? { ...partial } : {};

  if (!Array.isArray(normalizedPartial.posterSlides) && Object.hasOwn(normalizedPartial, 'posterUrl')) {
    const legacyUrl = sanitizePosterUrl(normalizedPartial.posterUrl, '');
    const legacyLink = sanitizePosterUrl(normalizedPartial.posterLink, '');
    normalizedPartial.posterSlides = legacyUrl ? [{ url: legacyUrl, link: legacyLink }] : [];
  }

  const merged = normalizeConfig({
    ...current.config,
    ...normalizedPartial,
    recommendWeights: normalizedPartial.recommendWeights
      ? { ...current.config.recommendWeights, ...normalizedPartial.recommendWeights }
      : current.config.recommendWeights,
    recommendTypeBonus: normalizedPartial.recommendTypeBonus
      ? { ...current.config.recommendTypeBonus, ...normalizedPartial.recommendTypeBonus }
      : current.config.recommendTypeBonus,
  });

  const now = new Date();
  const initVal = Boolean(markInitialized || current.initialized);

  await db
    .insert(siteConfig)
    .values({
      key: SITE_CONFIG_KEY,
      value: merged as unknown as Record<string, unknown>,
      initialized: initVal,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: siteConfig.key,
      set: {
        value: merged as unknown as Record<string, unknown>,
        initialized: sql`(${siteConfig.initialized} OR CAST(${initVal} AS BOOLEAN))`,
        updatedAt: now,
      },
    });

  return {
    initialized: initVal,
    updatedAt: now.toISOString(),
    config: merged,
  };
}
