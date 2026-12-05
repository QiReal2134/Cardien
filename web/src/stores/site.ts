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
  });
  const blocks = ref<BlockItem[]>([]);
  const pinned = ref<PinnedItem[]>([]);
  const wallBlocked = ref(false);
  const setupRequired = ref(false);
  const setupTokenConfigured = ref(true);
  const bootstrapped = ref(false);
  const loading = ref(false);
  const toasts = ref<ToastItem[]>([]);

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
    };
    if (typeof document !== 'undefined' && config.value.siteName) {
      document.title = `${config.value.siteName} · Rippling`;
    }
    usePrefsStore().syncSiteDefaultTheme(config.value.siteTheme);
  }

  /**
   * Loads `/api/bootstrap` — the single source of truth for clearing `wallBlocked` (fixes P2 #34).
   */
  async function loadBootstrap(): Promise<void> {
    loading.value = true;
    const auth = useAuthStore();
    try {
      const data = await api.bootstrap();
      if (data.config) {
        applyConfig(data.config);
      }
      auth.applySessionUser(data.user ?? null, data.permissions);
      blocks.value = Array.isArray(data.blocks) ? data.blocks : [];
      pinned.value = Array.isArray(data.pinned) ? data.pinned : [];
      setupRequired.value = Boolean(data.setupRequired);
      setupTokenConfigured.value = data.setupTokenConfigured ?? true;

      // Determine wallBlocked cleanly from bootstrap + loginWall policy
      const loggedIn = Boolean(data.user);
      wallBlocked.value = Boolean(data.wallBlocked) || (!loggedIn && config.value.loginWall === 'hard');
      bootstrapped.value = true;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'NOT_INITIALIZED') {
        setupRequired.value = true;
      } else if (err instanceof ApiError && err.code === 'LOGIN_WALL_REQUIRED') {
        wallBlocked.value = true;
      }
      bootstrapped.value = true;
    } finally {
      loading.value = false;
    }
  }

  async function refreshBlocks(): Promise<void> {
    try {
      const res = await api.listBlocks();
      blocks.value = res.blocks || [];
    } catch {
      // keep previous blocks
    }
  }

  return {
    config,
    blocks,
    pinned,
    wallBlocked,
    setupRequired,
    setupTokenConfigured,
    bootstrapped,
    loading,
    toasts,
    notify,
    dismissToast,
    applyConfig,
    loadBootstrap,
    refreshBlocks,
  };
});
