import { defineStore } from 'pinia';
import { ref } from 'vue';
import { DEFAULT_SITE_CONFIG, type SiteConfig } from '@shared/constants';
import { api, ApiError, type BlockItem, type PinnedItem } from '@web/api/client';
import { useAuthStore } from './auth';
import { usePrefsStore } from './prefs';

export interface ToastItem {
  id: number;
  type: 'info' | 'success' | 'warning' | 'error';
  message: string;
}

let toastSeq = 1;

export const useSiteStore = defineStore('site', () => {
  const config = ref<SiteConfig>({
    ...DEFAULT_SITE_CONFIG,
    recommendWeights: { ...DEFAULT_SITE_CONFIG.recommendWeights },
    recommendTypeBonus: { ...DEFAULT_SITE_CONFIG.recommendTypeBonus },
    posterSlides: [...DEFAULT_SITE_CONFIG.posterSlides],
    reportReasonLabels: { ...DEFAULT_SITE_CONFIG.reportReasonLabels },
    feedbackCategoryLabels: { ...DEFAULT_SITE_CONFIG.feedbackCategoryLabels },
  });
  const blocks = ref<BlockItem[]>([]);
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

  function applyConfig(partial?: Partial<SiteConfig>): void {
    if (!partial) return;
    config.value = {
      ...config.value,
      ...partial,
      recommendWeights: {
        ...config.value.recommendWeights,
        ...(partial.recommendWeights || {}),
      },
      recommendTypeBonus: {
        ...config.value.recommendTypeBonus,
        ...(partial.recommendTypeBonus || {}),
      },
      reportReasonLabels: {
        ...config.value.reportReasonLabels,
        ...(partial.reportReasonLabels || {}),
      },
      feedbackCategoryLabels: {
        ...config.value.feedbackCategoryLabels,
        ...(partial.feedbackCategoryLabels || {}),
      },
    };
    if (typeof document !== 'undefined' && config.value.siteName) {
      syncDocumentTitle();
    }
    usePrefsStore().syncSiteDefaultTheme(config.value.siteTheme);
  }

  const currentPageTitle = ref('');

  function syncDocumentTitle(pageTitle?: string): void {
    if (pageTitle !== undefined) {
      currentPageTitle.value = pageTitle;
    }
    if (typeof document === 'undefined') return;
    const siteName = config.value.siteName || 'Cardien';
    document.title = currentPageTitle.value ? `${currentPageTitle.value} · ${siteName}` : siteName;
  }

  /**
   * Loads `/api/bootstrap` — the single source of truth for clearing `wallBlocked` (fixes P2 #34).
   * Deduplicates concurrent calls and hydrates unread counts & blocks freshness timestamp.
   */
  async function loadBootstrap(): Promise<void> {
    if (bootstrapPromise) return bootstrapPromise;
    loading.value = true;
    const auth = useAuthStore();
    bootstrapPromise = (async () => {
      try {
        const data = await api.bootstrap();
        if (data.config) {
          applyConfig(data.config);
        }
        auth.applySessionUser(data.user ?? null, data.permissions);
        blocks.value = Array.isArray(data.blocks) ? data.blocks : [];
        pinned.value = Array.isArray(data.pinned) ? data.pinned : [];
        const nowMs = Date.now();
        if (blocks.value.length > 0) {
          lastBlocksFetchAt.value = nowMs;
        }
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
        bootstrapped.value = true;
      } catch (err) {
        if (err instanceof ApiError && err.code === 'NOT_INITIALIZED') {
          setupRequired.value = true;
          bootstrapped.value = true;
        } else if (err instanceof ApiError && err.code === 'LOGIN_WALL_REQUIRED') {
          wallBlocked.value = true;
          bootstrapped.value = true;
        } else if (
          err instanceof ApiError &&
          err.code !== 'NETWORK_ERROR' &&
          err.status >= 400 &&
          err.status < 500
        ) {
          bootstrapped.value = true;
        }
      } finally {
        loading.value = false;
        bootstrapPromise = null;
      }
    })();
    return bootstrapPromise;
  }

  function syncUnreadCounts(messages: number, notifications: number): void {
    unreadMessages.value = Number(messages || 0);
    unreadNotifications.value = Number(notifications || 0);
    lastUnreadFetchAt.value = Date.now();
  }

  async function refreshUnread(force = false): Promise<void> {
    const auth = useAuthStore();
    if (!auth.isLoggedIn) {
      unreadMessages.value = 0;
      unreadNotifications.value = 0;
      return;
    }
    if (!force && typeof document !== 'undefined' && document.hidden) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastUnreadFetchAt.value < 20_000) return;
    lastUnreadFetchAt.value = nowMs;
    try {
      const res = await api.getUnreadCounts();
      syncUnreadCounts(res.unreadMessages || 0, res.unreadNotifications || 0);
    } catch {
      // ignore transient error
    }
  }

  async function refreshBlocks(force = false): Promise<void> {
    const nowMs = Date.now();
    if (!force && blocks.value.length > 0 && nowMs - lastBlocksFetchAt.value < 30_000) {
      return;
    }
    if (!force && blocksPromise) return blocksPromise;
    blocksPromise = (async () => {
      try {
        const res = await api.listBlocks();
        blocks.value = res.blocks || [];
        lastBlocksFetchAt.value = Date.now();
      } catch {
        // keep previous blocks
      } finally {
        blocksPromise = null;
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
    wallBlocked,
    setupRequired,
    setupTokenConfigured,
    bootstrapped,
    loading,
    toasts,
    notify,
    dismissToast,
    applyConfig,
    syncDocumentTitle,
    loadBootstrap,
    syncUnreadCounts,
    refreshUnread,
    refreshBlocks,
  };
});
