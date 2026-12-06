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
  FEEDBACK_CATEGORIES,
  LOGIN_WALL_MODES,
  MAX_CREDIT_DESCRIPTION_LENGTH,
  MAX_CREDIT_ENTRIES,
  MAX_CREDIT_NAME_LENGTH,
  MODERATION_MODES,
  REPORT_REASON_CODES,
  type CreditEntry,
  type FeedbackCategory,
  type LoginWallMode,
  type ModerationMode,
  type PosterSlide,
  type RecommendTypeBonus,
  type RecommendWeights,
  type ReportReasonCode,
  type SiteConfig,
} from '@shared/constants';
import type { DbExecutor } from '../client.js';
import type { KvStore } from '../../services/cache-kv.js';
import { siteConfig } from '../schema.js';

export const SITE_CONFIG_KEY = 'site_config';
export const SITE_CONFIG_CACHE_KEY = 'site:config:v1';
const SITE_CONFIG_CACHE_TTL_SEC = 30;

export {
  DEFAULT_RECOMMEND_WEIGHTS as DEFAULT_WEIGHTS,
  DEFAULT_RECOMMEND_TYPE_BONUS as DEFAULT_TYPE_BONUS,
  DEFAULT_SITE_CONFIG,
};
export type {
  CreditEntry,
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

export type SiteConfigPatch = Partial<
  Omit<SiteConfig, 'recommendWeights' | 'recommendTypeBonus' | 'reportReasonLabels' | 'feedbackCategoryLabels' | 'credits'>
> & {
  recommendWeights?: Partial<RecommendWeights>;
  recommendTypeBonus?: Partial<RecommendTypeBonus>;
  reportReasonLabels?: Partial<Record<ReportReasonCode, string>>;
  feedbackCategoryLabels?: Partial<Record<FeedbackCategory, string>>;
  credits?: CreditEntry[];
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

const MAX_REGEX_QUANTIFIER_BOUND = 64;
const MAX_REGEX_QUANTIFIER_COUNT = 10;
const REGEX_OVERLAP_PROBES: readonly string[] = [
  ...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)),
  '中',
];

function regexAtomsOverlap(atomA: string, atomB: string): boolean {
  try {
    const reA = new RegExp(`^(?:${atomA})$`);
    const reB = new RegExp(`^(?:${atomB})$`);
    for (const ch of REGEX_OVERLAP_PROBES) {
      if (reA.test(ch) && reB.test(ch)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Validates studentIdPattern rejecting nested groups, quantified groups, backreferences,
 * lookarounds, excessive quantifier bounds, and consecutive overlapping quantified atoms
 * (e.g. `\w+\w+`, `[a-z]+[a-z]+`, `.*.*`) to prevent ReDoS.
 */
export function sanitizeRegexPattern(raw: unknown, fallback: string = DEFAULT_SITE_CONFIG.studentIdPattern): string {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 120) return fallback;

  let depth = 0;
  let inCharClass = false;
  let charClassStart = -1;
  let prevWasQuantifier = false;
  let quantifierCount = 0;
  let curAtom: string | null = null;
  let prevQuantifiedAtom: string | null = null;
  let prevQuantifiedVariable = false;

  const resetChain = () => {
    prevWasQuantifier = false;
    curAtom = null;
    prevQuantifiedAtom = null;
    prevQuantifiedVariable = false;
  };

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]!;
    if (ch === '\\') {
      if (i + 1 >= s.length) return fallback;
      const next = s[i + 1]!;
      if (!inCharClass && next >= '1' && next <= '9') return fallback;
      if (!inCharClass) {
        if (next === 'b' || next === 'B') {
          resetChain();
        } else {
          prevWasQuantifier = false;
          curAtom = `\\${next}`;
        }
      }
      i += 1;
      continue;
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        prevWasQuantifier = false;
        curAtom = s.slice(charClassStart, i + 1);
      }
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      charClassStart = i;
      prevWasQuantifier = false;
      curAtom = null;
      continue;
    }

    if (ch === '(') {
      if (s[i + 1] === '?' && (s[i + 2] === '=' || s[i + 2] === '!' || s[i + 2] === '<')) {
        return fallback;
      }
      depth += 1;
      if (depth > 1) return fallback;
      resetChain();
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
      resetChain();
      continue;
    }

    if (ch === '|' || ch === '^' || ch === '$') {
      resetChain();
      continue;
    }

    let isQuantifier = false;
    let isVariableQuantifier = false;
    if (ch === '*' || ch === '+' || ch === '?') {
      isQuantifier = true;
      isVariableQuantifier = true;
    } else if (ch === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(s.slice(i));
      if (m) {
        const minBound = Number(m[1]);
        const hasComma = m[0].includes(',');
        const hasMax = m[2] !== undefined && m[2] !== '';
        const maxBound = hasMax ? Number(m[2]) : minBound;
        if (
          !Number.isInteger(minBound) ||
          minBound > MAX_REGEX_QUANTIFIER_BOUND ||
          (hasMax && (!Number.isInteger(maxBound) || maxBound > MAX_REGEX_QUANTIFIER_BOUND || maxBound < minBound))
        ) {
          return fallback;
        }
        isQuantifier = true;
        isVariableQuantifier = hasComma ? !hasMax || maxBound !== minBound : false;
        i += m[0].length - 1;
      }
    }

    if (isQuantifier) {
      if (prevWasQuantifier || curAtom === null) return fallback;
      quantifierCount += 1;
      if (quantifierCount > MAX_REGEX_QUANTIFIER_COUNT) return fallback;
      if (
        prevQuantifiedAtom !== null &&
        prevQuantifiedVariable &&
        isVariableQuantifier &&
        regexAtomsOverlap(prevQuantifiedAtom, curAtom)
      ) {
        return fallback;
      }
      prevWasQuantifier = true;
      prevQuantifiedAtom = curAtom;
      prevQuantifiedVariable = isVariableQuantifier;
      curAtom = null;
      continue;
    }

    // Unquantified literal or wildcard atom breaks any immediately preceding quantified chain
    if (curAtom !== null) {
      prevQuantifiedAtom = null;
      prevQuantifiedVariable = false;
    }
    prevWasQuantifier = false;
    curAtom = ch === '.' ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

const MAX_LABEL_LENGTH = 40;

function normalizeLabelMap<K extends string>(
  raw: unknown,
  keys: readonly K[],
  defaults: Readonly<Record<K, string>>,
): Record<K, string> {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out = {} as Record<K, string>;
  for (const key of keys) {
    const clean = sanitizeText(src[key] ?? '', true).slice(0, MAX_LABEL_LENGTH);
    out[key] = clean || defaults[key];
  }
  return out;
}

export function normalizeReportReasonLabels(raw: unknown): Record<ReportReasonCode, string> {
  return normalizeLabelMap(raw, REPORT_REASON_CODES, DEFAULT_SITE_CONFIG.reportReasonLabels);
}

export function normalizeFeedbackCategoryLabels(raw: unknown): Record<FeedbackCategory, string> {
  return normalizeLabelMap(raw, FEEDBACK_CATEGORIES, DEFAULT_SITE_CONFIG.feedbackCategoryLabels);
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

function normalizeCredits(raw: unknown): CreditEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: CreditEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = sanitizeText(rec.name ?? '', true).slice(0, MAX_CREDIT_NAME_LENGTH);
    if (!name) continue;
    out.push({
      name,
      description: sanitizeText(rec.description ?? '', false).slice(0, MAX_CREDIT_DESCRIPTION_LENGTH),
      avatarUrl: sanitizePosterUrl(rec.avatarUrl, ''),
    });
    if (out.length >= MAX_CREDIT_ENTRIES) break;
  }
  return out;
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
  const cleanChatRoomName = sanitizeText(src.chatRoomName ?? '', true);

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
    chatRoomName: (cleanChatRoomName || DEFAULT_SITE_CONFIG.chatRoomName).slice(0, 24),
    reportReasonLabels: normalizeReportReasonLabels(src.reportReasonLabels),
    feedbackCategoryLabels: normalizeFeedbackCategoryLabels(src.feedbackCategoryLabels),
    creditsEnabled: src.creditsEnabled === true,
    creditsTitle:
      sanitizeText(src.creditsTitle ?? '', true).slice(0, 24) || DEFAULT_SITE_CONFIG.creditsTitle,
    credits: normalizeCredits(src.credits),
  };
}

const EPOCH_ISO = new Date(0).toISOString();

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
      updatedAt: EPOCH_ISO,
      config: normalizeConfig(DEFAULT_SITE_CONFIG),
    };
  }

  const parsed =
    row.value && typeof row.value === 'object' && !Array.isArray(row.value)
      ? row.value
      : {};

  return {
    initialized: Boolean(row.initialized),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt ?? EPOCH_ISO),
    config: normalizeConfig(parsed),
  };
}

export async function invalidateSiteConfigCache(kv?: KvStore | null): Promise<void> {
  if (!kv) return;
  try {
    await kv.delete(SITE_CONFIG_CACHE_KEY);
  } catch {
    /* ignore cache delete failure */
  }
}

export async function getCachedSiteConfigRow(
  db: DbExecutor,
  kv?: KvStore | null,
): Promise<SiteConfigRow> {
  if (kv) {
    try {
      const raw = await kv.get(SITE_CONFIG_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<SiteConfigRow>;
        if (typeof parsed.initialized === 'boolean' && parsed.config && typeof parsed.updatedAt === 'string') {
          return {
            initialized: parsed.initialized,
            updatedAt: parsed.updatedAt,
            config: parsed.config,
          };
        }
      }
    } catch {
      /* ignore cache read/parse failure */
    }
  }

  const row = await getSiteConfigRow(db);

  if (kv) {
    try {
      await kv.put(SITE_CONFIG_CACHE_KEY, JSON.stringify(row), {
        expirationTtl: SITE_CONFIG_CACHE_TTL_SEC,
      });
    } catch {
      /* ignore cache write failure */
    }
  }

  return row;
}

const SITE_CONFIG_ADVISORY_LOCK_ID = 72839104;

export async function saveSiteConfig(
  db: DbExecutor,
  partial: SiteConfigPatch,
  markInitialized = true,
  kv?: KvStore | null,
): Promise<SiteConfigRow> {
  const normalizedPartial: SiteConfigPatch =
    partial && typeof partial === 'object' && !Array.isArray(partial) ? { ...partial } : {};

  if (!Array.isArray(normalizedPartial.posterSlides) && Object.hasOwn(normalizedPartial, 'posterUrl')) {
    const legacyUrl = sanitizePosterUrl(normalizedPartial.posterUrl, '');
    const legacyLink = sanitizePosterUrl(normalizedPartial.posterLink, '');
    normalizedPartial.posterSlides = legacyUrl ? [{ url: legacyUrl, link: legacyLink }] : [];
  }

  const saved = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SITE_CONFIG_ADVISORY_LOCK_ID})`);

    const existingRows = await tx
      .select({
        value: siteConfig.value,
        initialized: siteConfig.initialized,
      })
      .from(siteConfig)
      .where(eq(siteConfig.key, SITE_CONFIG_KEY))
      .for('update')
      .limit(1);

    const existing = existingRows[0];
    const currentConfig = normalizeConfig(
      existing?.value && typeof existing.value === 'object' && !Array.isArray(existing.value)
        ? existing.value
        : DEFAULT_SITE_CONFIG,
    );

    const merged = normalizeConfig({
      ...currentConfig,
      ...normalizedPartial,
      recommendWeights: normalizedPartial.recommendWeights
        ? { ...currentConfig.recommendWeights, ...normalizedPartial.recommendWeights }
        : currentConfig.recommendWeights,
      recommendTypeBonus: normalizedPartial.recommendTypeBonus
        ? { ...currentConfig.recommendTypeBonus, ...normalizedPartial.recommendTypeBonus }
        : currentConfig.recommendTypeBonus,
      reportReasonLabels: normalizedPartial.reportReasonLabels
        ? { ...currentConfig.reportReasonLabels, ...normalizedPartial.reportReasonLabels }
        : currentConfig.reportReasonLabels,
      feedbackCategoryLabels: normalizedPartial.feedbackCategoryLabels
        ? { ...currentConfig.feedbackCategoryLabels, ...normalizedPartial.feedbackCategoryLabels }
        : currentConfig.feedbackCategoryLabels,
    });

    const now = new Date();
    const initVal = Boolean(markInitialized || existing?.initialized);

    await tx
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
  });

  await invalidateSiteConfigCache(kv);

  return saved;
}
