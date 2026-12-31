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
  LEGACY_POSTER_SLIDES,
  LOGIN_WALL_MODES,
  MAX_CREDIT_DESCRIPTION_LENGTH,
  MAX_CREDIT_ENTRIES,
  MAX_CREDIT_NAME_LENGTH,
  MAX_CUSTOM_CSS_LENGTH,
  MAX_CUSTOM_NAV_LINKS,
  MODERATION_MODES,
  REGISTRATION_MODES,
  REPORT_REASON_CODES,
  THEME_PRESETS,
  type CreditEntry,
  type CustomNavLink,
  type FeedbackCategory,
  type LoginWallMode,
  type ModerationMode,
  type PosterSlide,
  type RecommendTypeBonus,
  type RecommendWeights,
  type RegistrationMode,
  type ReportReasonCode,
  type SiteConfig,
  type ThemePreset,
} from '@shared/constants';
import {
  PLUGIN_DEFINITIONS,
  GXSC_INSTALLED,
  normalizePluginFlags,
  type PluginFlags,
} from '@shared/plugins';
import type { DbExecutor } from '../client.js';
import type { KvStore } from '../../services/cache-kv.js';
import { blocks, siteConfig } from '../schema.js';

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
  PluginFlags,
  PosterSlide,
  RecommendTypeBonus,
  RecommendWeights,
  RegistrationMode,
  SiteConfig,
};

export interface SiteConfigRow {
  initialized: boolean;
  updatedAt: string;
  config: SiteConfig;
}

export type SiteConfigPatch = Partial<
  Omit<
    SiteConfig,
    | 'recommendWeights'
    | 'recommendTypeBonus'
    | 'reportReasonLabels'
    | 'feedbackCategoryLabels'
    | 'credits'
    | 'plugins'
  >
> & {
  recommendWeights?: Partial<RecommendWeights>;
  recommendTypeBonus?: Partial<RecommendTypeBonus>;
  reportReasonLabels?: Partial<Record<ReportReasonCode, string>>;
  feedbackCategoryLabels?: Partial<Record<FeedbackCategory, string>>;
  credits?: CreditEntry[];
  plugins?: Partial<PluginFlags>;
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
  return LEGACY_POSTER_SLIDES.map((s) => ({ ...s }));
}

function mergePluginFlags(current: PluginFlags, patch?: Partial<PluginFlags>): PluginFlags {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ...current };
  }
  const next: PluginFlags = { ...current };
  for (const def of PLUGIN_DEFINITIONS) {
    const val = patch[def.id];
    if (typeof val === 'boolean') {
      next[def.id] = val;
    }
  }
  return next;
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

  const regCandidate = String(src.registrationMode ?? '');
  const registrationMode: RegistrationMode = (REGISTRATION_MODES as readonly string[]).includes(regCandidate)
    ? (regCandidate as RegistrationMode)
    : 'sms';

  const themePresetCandidate = String(src.themePreset ?? '');
  const themePreset: ThemePreset = (THEME_PRESETS as readonly string[]).includes(themePresetCandidate)
    ? (themePresetCandidate as ThemePreset)
    : 'default';

  const rawCustomCss = typeof src.customCss === 'string'
    ? src.customCss.replace(/<\/?style\b[^>]*>/gi, '').slice(0, MAX_CUSTOM_CSS_LENGTH)
    : '';

  const customNavLinks: CustomNavLink[] = Array.isArray(src.customNavLinks)
    ? src.customNavLinks
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item, idx) => ({
          id: sanitizeText(item.id ?? `nav_${idx + 1}`, true).slice(0, 40) || `nav_${idx + 1}`,
          label: sanitizeText(item.label ?? '', true).slice(0, 24),
          url: sanitizePosterUrl(item.url, ''),
          newTab: item.newTab === true,
        }))
        .filter((item) => item.label.length > 0 && item.url.length > 0)
        .slice(0, MAX_CUSTOM_NAV_LINKS)
    : [];

  const siteTheme = src.siteTheme === 'dark' ? 'dark' : 'light';
  const perPageNum = Number(src.perPage);
  const perPage = [10, 20, 30, 50].includes(perPageNum) ? perPageNum : 20;

  const cleanName = sanitizeText(src.siteName ?? '', true);
  const cleanIntro =
    src.siteIntro !== undefined && src.siteIntro !== null
      ? sanitizeText(src.siteIntro, false)
      : DEFAULT_SITE_CONFIG.siteIntro;
  const posterSlides = normalizePosterSlides(src.posterSlides, src.posterUrl, src.posterLink);
  const cleanChatRoomName = sanitizeText(src.chatRoomName ?? '', true);

  return {
    siteName: (cleanName || DEFAULT_SITE_CONFIG.siteName).slice(0, 40),
    siteMode: src.siteMode === 'blog' ? 'blog' : 'forum',
    siteIntro: cleanIntro.slice(0, 160),
    siteTheme,
    loginWall,
    allowAnonymous: src.allowAnonymous !== false,
    campusTopicsEnabled: src.campusTopicsEnabled !== false,
    perPage,
    posterEnabled: src.posterEnabled !== false,
    posterSlides,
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
    /* 缺省视为「不强制」：老配置未写入该字段时不阻断注册 */
    requireInviteCode: src.requireInviteCode === true,
    registrationMode,
    themePreset,
    customCss: rawCustomCss,
    customNavLinks,
    plugins: normalizePluginFlags(src.plugins),
  };
}

const EPOCH_ISO = new Date(0).toISOString();

export async function getSiteConfigRow(db: DbExecutor, lock?: 'share'): Promise<SiteConfigRow> {
  const query = db
    .select({
      value: siteConfig.value,
      initialized: siteConfig.initialized,
      updatedAt: siteConfig.updatedAt,
    })
    .from(siteConfig)
    .where(eq(siteConfig.key, SITE_CONFIG_KEY))
    .limit(1);

  const [row] = await (lock ? query.for(lock) : query);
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
            /* 缓存可能由旧版本写入（缺少后加的字段），必须重新归一化后再返回 */
            config: normalizeConfig(parsed.config),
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

export class InvitePluginConflictError extends Error {}

/** Never change an existing board's visibility. Called in the setup/config transaction. */
export async function ensurePublicWritingBlock(db: DbExecutor, mode: 'blog' | 'forum') {
  const existing = await db.select({ id: blocks.id }).from(blocks).where(eq(blocks.isPrivate, false)).limit(1);
  if (existing.length) return;
  const base = mode === 'blog' ? 'articles' : 'general';
  const id = crypto.randomUUID();
  const values = { id, name: mode === 'blog' ? '文章' : '综合讨论', slug: base };
  const created = await db.insert(blocks).values(values).onConflictDoNothing().returning({ id: blocks.id });
  if (!created.length) await db.insert(blocks).values({ ...values, slug: base + '-' + id });
}

export async function saveSiteConfig(
  db: DbExecutor,
  partial: SiteConfigPatch,
  markInitialized = true,
  kv?: KvStore | null,
): Promise<SiteConfigRow> {
  const normalizedPartial: SiteConfigPatch = {};
  if (partial && typeof partial === 'object' && !Array.isArray(partial)) {
    for (const [k, v] of Object.entries(partial)) {
      if (v !== undefined) {
        (normalizedPartial as Record<string, unknown>)[k] = v;
      }
    }
  }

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
      plugins: mergePluginFlags(currentConfig.plugins, normalizedPartial.plugins),
    });
    if (merged.requireInviteCode && !merged.plugins.invites &&
        (GXSC_INSTALLED || normalizedPartial.requireInviteCode === true)) {
      throw new InvitePluginConflictError(
        currentConfig.requireInviteCode ? '请先关闭强制邀请码' : '请先启用邀请码插件',
      );
    }

    const now = new Date();
    const initVal = Boolean(markInitialized || existing?.initialized);
    if (normalizedPartial.siteMode === 'blog') await ensurePublicWritingBlock(tx, 'blog');
    const persisted: Record<string, unknown> = { ...merged };
    // Only write flags owned by installed plugins. Preserve dormant modules across a reinstall.
    const previous = existing?.value?.plugins;
    if (PLUGIN_DEFINITIONS.length === 0) {
      if (existing?.value && Object.hasOwn(existing.value, 'plugins')) persisted.plugins = previous;
      else delete persisted.plugins;
    } else {
      const flags: Record<string, unknown> = previous && typeof previous === 'object' && !Array.isArray(previous)
        ? { ...previous } : {};
      for (const { id } of PLUGIN_DEFINITIONS) flags[id] = merged.plugins[id];
      persisted.plugins = flags;
    }

    await tx
      .insert(siteConfig)
      .values({
        key: SITE_CONFIG_KEY,
        value: persisted,
        initialized: initVal,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: siteConfig.key,
        set: {
          value: persisted,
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
