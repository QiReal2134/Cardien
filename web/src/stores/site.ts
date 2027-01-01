import { defineStore } from 'pinia';
import { ref } from 'vue';
import { DEFAULT_SITE_CONFIG, type SiteConfig } from '@shared/constants';
import {
  FORUM_PLUGINS,
  LEGACY_PLUGINS,
  PLUGIN_DEFINITIONS,
  isPluginEnabled as checkPluginEnabled,
  type PluginFlags,
  type PluginId,
} from '@shared/plugins';
import { api, ApiError, clearApiCache, type BlockItem, type PinnedItem } from '@web/api/client';
import { useAuthStore } from './auth';
import { usePrefsStore } from './prefs';

export type RegistrationMode = 'account' | 'sms' | 'email';

export type SiteConfigState = SiteConfig & {
  plugins: PluginFlags;
  registrationMode: RegistrationMode;
};

export type PartialSiteConfigInput = Omit<Partial<SiteConfig>, 'plugins' | 'registrationMode'> & {
  plugins?: Partial<PluginFlags>;
  registrationMode?: RegistrationMode;
};

export interface ToastItem {
  id: number;
  type: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

let toastSeq = 1;

const SITE_META_CACHE_KEY = 'cardien.site_meta.v1';
const SITE_META_CACHE_TTL_MS = 5 * 60_000;

interface PublicSiteMetaCache {
  expiresAt: number;
  siteName: string;
  siteMode?: SiteConfig['siteMode'];
  siteIntro?: string;
  siteTheme: SiteConfig['siteTheme'];
  posterEnabled?: boolean;
  posterSlides: SiteConfig['posterSlides'];
  perPage: number;
  plugins?: PluginFlags;
  registrationMode?: RegistrationMode;
  blocks: BlockItem[];
}

function resolvePluginFlags(plugins?: Partial<PluginFlags>): PluginFlags {
  const resolved = { ...FORUM_PLUGINS };
  for (const def of PLUGIN_DEFINITIONS) {
    resolved[def.id] = checkPluginEnabled({ plugins }, def.id);
  }
  return resolved;
}

function resolveRegistrationMode(mode?: unknown): RegistrationMode {
  if (mode === 'account' || mode === 'email') return mode;
  return 'sms';
}

function getDefaultPlugins(): PluginFlags {
  const defaults = DEFAULT_SITE_CONFIG as PartialSiteConfigInput;
  return defaults.plugins ? resolvePluginFlags(defaults.plugins) : { ...FORUM_PLUGINS };
}

function getDefaultRegistrationMode(): RegistrationMode {
  const defaults = DEFAULT_SITE_CONFIG as PartialSiteConfigInput;
  if (defaults.registrationMode === 'sms' || defaults.registrationMode === 'email') {
    return defaults.registrationMode;
  }
  return 'account';
}

function applyRuntimeTheme(preset?: string, customCss?: string): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  const cleanPreset = preset && preset !== 'default' ? preset : 'default';
  document.documentElement.setAttribute('data-theme-preset', cleanPreset);
  const styleId = 'cardien-custom-theme';
  let styleEl = document.getElementById?.(styleId) as HTMLStyleElement | null | undefined;
  const css = typeof customCss === 'string' ? customCss.replace(/<\/?style\b[^>]*>/gi, '').trim() : '';
  if (css) {
    if (!styleEl && typeof document.createElement === 'function' && document.head) {
      styleEl = document.createElement('style');
      styleEl.id = styleId;
      document.head.appendChild(styleEl);
    }
    if (styleEl) styleEl.textContent = css;
  } else if (styleEl) {
    styleEl.remove();
  }
}

function readSiteMetaCache(): PublicSiteMetaCache | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage?.getItem(SITE_META_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PublicSiteMetaCache>;
    if (!parsed || typeof parsed.expiresAt !== 'number' || Date.now() > parsed.expiresAt) {
      window.localStorage?.removeItem(SITE_META_CACHE_KEY);
      return null;
    }
    if (typeof parsed.siteName !== 'string' || !Array.isArray(parsed.posterSlides)) {
      return null;
    }
    return parsed as PublicSiteMetaCache;
  } catch {
    return null;
  }
}

function writeSiteMetaCache(cfg: SiteConfigState, blockList: BlockItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    const publicBlocks = blockList
      .filter((b) => !b.isPrivate)
      .map((b) => ({
        id: b.id,
        slug: b.slug,
        name: b.name,
        description: b.description,
        isAnonymous: b.isAnonymous,
        isPrivate: false,
        sortOrder: b.sortOrder,
        postCount: b.postCount,
      }));
    const payload: PublicSiteMetaCache = {
      expiresAt: Date.now() + SITE_META_CACHE_TTL_MS,
      siteName: cfg.siteName,
      siteMode: cfg.siteMode,
      siteIntro: cfg.siteIntro,
      siteTheme: cfg.siteTheme,
      posterEnabled: cfg.posterEnabled,
      posterSlides: cfg.posterSlides,
      perPage: cfg.perPage,
      plugins: { ...cfg.plugins },
      registrationMode: cfg.registrationMode,
      blocks: publicBlocks,
    };
    window.localStorage?.setItem(SITE_META_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Storage unavailable in restricted WebView
  }
}

function clearSiteMetaCache(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage?.removeItem(SITE_META_CACHE_KEY);
  } catch {
    // ignore
  }
}

export const useSiteStore = defineStore('site', () => {
  const cachedMeta = readSiteMetaCache();
  const config = ref<SiteConfigState>({
    ...DEFAULT_SITE_CONFIG,
    ...(cachedMeta
      ? {
          siteName: cachedMeta.siteName,
          siteMode: cachedMeta.siteMode === 'blog' ? 'blog' : 'forum',
          ...(typeof cachedMeta.siteIntro === 'string' ? { siteIntro: cachedMeta.siteIntro } : {}),
          siteTheme: cachedMeta.siteTheme,
          ...(typeof cachedMeta.posterEnabled === 'boolean'
            ? { posterEnabled: cachedMeta.posterEnabled }
            : {}),
          posterSlides: cachedMeta.posterSlides,
          perPage: cachedMeta.perPage,
        }
      : {}),
    plugins: cachedMeta?.plugins ? resolvePluginFlags(cachedMeta.plugins) : getDefaultPlugins(),
    registrationMode:
      cachedMeta?.registrationMode === 'account' ||
      cachedMeta?.registrationMode === 'sms' ||
      cachedMeta?.registrationMode === 'email'
        ? cachedMeta.registrationMode
        : getDefaultRegistrationMode(),
    recommendWeights: { ...DEFAULT_SITE_CONFIG.recommendWeights },
    recommendTypeBonus: { ...DEFAULT_SITE_CONFIG.recommendTypeBonus },
    posterSlides: [...(cachedMeta?.posterSlides ?? DEFAULT_SITE_CONFIG.posterSlides)],
    reportReasonLabels: { ...DEFAULT_SITE_CONFIG.reportReasonLabels },
    feedbackCategoryLabels: { ...DEFAULT_SITE_CONFIG.feedbackCategoryLabels },
  });
  const blocks = ref<BlockItem[]>(cachedMeta?.blocks ?? []);
  const pinned = ref<PinnedItem[]>([]);
  const unreadMessages = ref(0);
  const unreadNotifications = ref(0);
  const lastUnreadFetchAt = ref(0);
  const lastBlocksFetchAt = ref(0);
  const wallBlocked = ref(false);
  const setupRequired = ref(false);
  const setupTokenConfigured = ref(true);
  const bootstrapped = ref(false);
  const loading = ref(false);
  const toasts = ref<ToastItem[]>([]);
  let bootstrapPromise: Promise<void> | null = null;
  let bootstrapEpoch = 0;
  const blocksLoading = ref(false);
  const blocksError = ref('');
  let unreadSeq = 0;
  let blocksSeq = 0;
  let blocksPromise: Promise<void> | null = null;

  function notify(message: string, type: ToastItem['type'] = 'info', durationMs = 3400): void {
    const id = toastSeq++;
    toasts.value.push({ id, type, message });
    if (toasts.value.length > 4) {
      toasts.value.shift();
    }
    if (durationMs > 0 && typeof window !== 'undefined') {
      window.setTimeout(() => dismissToast(id), durationMs);
    }
  }

  function dismissToast(id: number): void {
    const idx = toasts.value.findIndex((t) => t.id === id);
    if (idx !== -1) toasts.value.splice(idx, 1);
  }

  function isPluginEnabled(id: PluginId): boolean {
    return checkPluginEnabled(config.value, id);
  }

  function applyConfig(partial?: PartialSiteConfigInput, opts?: { fromServer?: boolean }): void {
    if (!partial) return;
    const nextPlugins =
      partial.plugins !== undefined
        ? resolvePluginFlags(partial.plugins)
        : opts?.fromServer
          ? { ...LEGACY_PLUGINS }
          : { ...config.value.plugins };
    // Cached post/profile responses can omit data for disabled plugins.
    if (bootstrapped.value && PLUGIN_DEFINITIONS.some(({ id }) => nextPlugins[id] !== config.value.plugins[id])) {
      clearApiCache();
    }
    const nextRegistrationMode =
      partial.registrationMode === 'account' || partial.registrationMode === 'sms' || partial.registrationMode === 'email'
        ? partial.registrationMode
        : opts?.fromServer
          ? resolveRegistrationMode(undefined)
          : config.value.registrationMode;

    config.value = {
      ...config.value,
      ...partial,
      plugins: nextPlugins,
      registrationMode: nextRegistrationMode,
      recommendWeights: {
        ...config.value.recommendWeights,
        ...(partial.recommendWeights || {}),
      },
      recommendTypeBonus: {
        ...config.value.recommendTypeBonus,
        ...(partial.recommendTypeBonus || {}),
      },
      posterSlides: Array.isArray(partial.posterSlides)
        ? partial.posterSlides.map((s) => ({ ...s }))
        : config.value.posterSlides,
      reportReasonLabels: {
        ...config.value.reportReasonLabels,
        ...(partial.reportReasonLabels || {}),
      },
      feedbackCategoryLabels: {
        ...config.value.feedbackCategoryLabels,
        ...(partial.feedbackCategoryLabels || {}),
      },
      credits: Array.isArray(partial.credits)
        ? partial.credits.map((c) => ({ ...c }))
        : config.value.credits,
    };
    usePrefsStore().syncSiteDefaultTheme(config.value.siteTheme);
    applyRuntimeTheme(config.value.themePreset, config.value.customCss);
    if (bootstrapped.value && !setupRequired.value) {
      const auth = useAuthStore();
      if (!auth.isLoggedIn) {
        if (config.value.loginWall === 'hard') wallBlocked.value = true;
        else if (config.value.loginWall === 'none') wallBlocked.value = false;
      }
      if (wallBlocked.value || config.value.loginWall !== 'none') {
        clearSiteMetaCache();
      } else {
        writeSiteMetaCache(config.value, blocks.value);
      }
    }
  }

  function invalidateBootstrap(): void {
    bootstrapEpoch += 1;
    bootstrapPromise = null;
    loading.value = false;
  }

  /**
   * Loads `/api/bootstrap` — the single source of truth for clearing `wallBlocked` (fixes P2 #34).
   * Deduplicates concurrent calls within the same auth epoch and discards stale responses.
   */
  async function loadBootstrap(opts?: { force?: boolean }): Promise<void> {
    if (opts?.force) {
      invalidateBootstrap();
    } else if (bootstrapPromise) {
      return bootstrapPromise;
    }
    const epoch = bootstrapEpoch;
    loading.value = true;
    const auth = useAuthStore();
    let promise!: Promise<void>;
    promise = (async () => {
      try {
        const data = await api.bootstrap({ fresh: opts?.force });
        if (epoch !== bootstrapEpoch) return;
        if (data.config) {
          applyConfig(data.config as PartialSiteConfigInput, { fromServer: true });
        }
        auth.applySessionUser(data.user ?? null, data.permissions);
        // Bootstrap replaces both snapshots, including a valid empty directory.
        ++blocksSeq;
        blocksPromise = null;
        blocksLoading.value = false;
        blocksError.value = '';
        blocks.value = Array.isArray(data.blocks) ? data.blocks : [];
        pinned.value = Array.isArray(data.pinned) ? data.pinned : [];
        const nowMs = Date.now();
        lastBlocksFetchAt.value = Array.isArray(data.blocks) ? nowMs : 0;
        ++unreadSeq;
        if (data.user) {
          unreadMessages.value = Number(data.unreadMessages ?? 0);
          unreadNotifications.value = Number(data.unreadNotifications ?? 0);
          lastUnreadFetchAt.value = nowMs;
        } else {
          unreadMessages.value = 0;
          unreadNotifications.value = 0;
          lastUnreadFetchAt.value = 0;
        }
        setupRequired.value = Boolean(data.setupRequired);
        setupTokenConfigured.value = data.setupTokenConfigured ?? true;

        // Determine wallBlocked cleanly from bootstrap + loginWall policy
        const loggedIn = Boolean(data.user);
        wallBlocked.value = Boolean(data.wallBlocked) || (!loggedIn && config.value.loginWall === 'hard');
        if (wallBlocked.value || config.value.loginWall !== 'none') {
          clearSiteMetaCache();
        } else if (!setupRequired.value) {
          writeSiteMetaCache(config.value, blocks.value);
        }
        bootstrapped.value = true;
      } catch (err) {
        if (epoch !== bootstrapEpoch) return;
        if (err instanceof ApiError && err.code === 'NOT_INITIALIZED') {
          setupRequired.value = true;
          bootstrapped.value = true;
        } else if (err instanceof ApiError && err.code === 'LOGIN_WALL_REQUIRED') {
          wallBlocked.value = true;
          bootstrapped.value = true;
        } else if (
          err instanceof ApiError &&
          err.code !== 'NETWORK_ERROR' &&
          err.code !== 'TIMEOUT' &&
          err.code !== 'RATE_LIMITED' &&
          err.status >= 400 &&
          err.status < 500 &&
          err.status !== 408 &&
          err.status !== 429
        ) {
          bootstrapped.value = true;
        }
      } finally {
        if (epoch === bootstrapEpoch) {
          loading.value = false;
          if (bootstrapPromise === promise) {
            bootstrapPromise = null;
          }
        }
      }
    })();
    bootstrapPromise = promise;
    return promise;
  }

  function syncUnreadCounts(messages: number, notifications: number): void {
    ++unreadSeq;
    unreadMessages.value = Number(messages || 0);
    unreadNotifications.value = Number(notifications || 0);
    lastUnreadFetchAt.value = Date.now();
  }

  // Polls, route changes and local read actions share a single ordering.
  async function pullUnread(isCurrent: () => boolean = () => true, fresh = false): Promise<boolean> {
    const auth = useAuthStore();
    const owner = auth.currentUid;
    if (!owner || !auth.isLoggedIn) return false;
    const seq = ++unreadSeq;
    const res = await api.getUnreadCounts({ fresh });
    if (seq !== unreadSeq || !isCurrent() || !auth.isLoggedIn || auth.currentUid !== owner) return false;
    syncUnreadCounts(res.unreadMessages, res.unreadNotifications);
    return true;
  }

  async function refreshUnread(force = false): Promise<void> {
    const auth = useAuthStore();
    if (!auth.isLoggedIn) {
      syncUnreadCounts(0, 0);
      lastUnreadFetchAt.value = 0;
      return;
    }
    if (!force && typeof document !== 'undefined' && document.hidden) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastUnreadFetchAt.value < 20_000) return;
    try {
      await pullUnread(undefined, force);
    } catch {
      // ignore transient error
    }
  }

  async function refreshBlocks(force = false): Promise<void> {
    if (!force && blocksPromise) return blocksPromise;
    if (!force && lastBlocksFetchAt.value && Date.now() - lastBlocksFetchAt.value < 30_000) return;
    const auth = useAuthStore();
    const owner = auth.currentUid;
    const seq = ++blocksSeq;
    blocksLoading.value = true;
    blocksError.value = '';
    blocksPromise = (async () => {
      try {
        const res = await api.listBlocks({ fresh: force });
        if (seq !== blocksSeq || auth.currentUid !== owner) return;
        blocks.value = res.blocks || [];
        lastBlocksFetchAt.value = Date.now();
      } catch (err) {
        if (seq === blocksSeq && auth.currentUid === owner) {
          blocksError.value = err instanceof ApiError ? err.message : '加载板块失败';
        }
      } finally {
        if (seq === blocksSeq) {
          blocksLoading.value = false;
          blocksPromise = null;
        }
      }
    })();
    return blocksPromise;
  }

  return {
    config,
    blocks,
    pinned,
    unreadMessages,
    unreadNotifications,
    lastBlocksFetchAt,
    blocksLoading,
    blocksError,
    wallBlocked,
    setupRequired,
    setupTokenConfigured,
    bootstrapped,
    loading,
    toasts,
    notify,
    dismissToast,
    isPluginEnabled,
    applyConfig,
    invalidateBootstrap,
    loadBootstrap,
    syncUnreadCounts,
    pullUnread,
    refreshUnread,
    refreshBlocks,
  };
});
