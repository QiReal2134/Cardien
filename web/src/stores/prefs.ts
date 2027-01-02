import type { PostKind } from '@shared/post-kind';
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type { PostVisibility, SiteTheme } from '@shared/constants';
import {
  detectHardwarePerfTier,
  prefersReducedMotionMedia,
  prefersReducedTransparencyMedia,
  startRuntimeFpsProbe,
  supportsBackdropFilter,
  type PerfMode,
  type PerfTier,
} from '@web/utils/device-perf';

export type ThemePreference = 'light' | 'dark';
export type { PerfMode, PerfTier };

const THEME_STORAGE_KEY = 'cardien.theme.v2';
const LEGACY_THEME_STORAGE_KEY = 'cardien.theme.v1';
const MOTION_STORAGE_KEY = 'cardien.motion.v2';
const PERF_STORAGE_KEY = 'cardien.perf.v2';
const SYS_NOTIF_STORAGE_KEY = 'cardien.sysnotif.v1';
const DRAFT_KEY_PREFIX = 'cardien.compose.draft.v2:';
const LEGACY_DRAFT_KEY = 'cardien.compose.draft.v1';
const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface ComposeDraftData {
  postKind?: PostKind;
  uid: string;
  topicId?: string;
  blockId: string;
  title: string;
  content: string;
  isAnonymous: boolean;
  visibility: PostVisibility;
  allowedUserIdsText: string;
  pollEnabled: boolean;
  pollMultiple?: boolean;
  pollQuestion?: string;
  pollOptions: string[];
  pollExpiresHours?: number;
  tocEnabled?: boolean;
  slug?: string;
  seriesName?: string;
  tagsText?: string;
  scheduledAtLocal?: string;
  seoMetaTitle?: string;
  seoMetaDescription?: string;
  seoKeywords?: string;
  updatedAt: number;
  expiresAt: number;
}

export type ComposeDraftInput = Omit<ComposeDraftData, 'uid' | 'updatedAt' | 'expiresAt'>;

function safeStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Restricted WebView storage
  }
  return null;
}

function normalizeUid(uid: string | null | undefined): string | null {
  if (uid === null || uid === undefined) return null;
  const trimmed = String(uid).trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function composeDraftKeyForUid(uid: string): string {
  return `${DRAFT_KEY_PREFIX}${encodeURIComponent(uid)}`;
}

/**
 * Pure user-isolated draft reader (fixes CODE-REVIEW P1-7):
 * Strictly requires non-empty `curUid`, exact `parsed.uid === curUid`,
 * and valid non-expired `parsed.expiresAt`. Otherwise purges immediately and returns `null`.
 */
export function readIsolatedComposeDraft(
  curUidRaw: string | null | undefined,
  storage: Storage | null = safeStorage(),
  nowMs: number = Date.now()
): ComposeDraftData | null {
  const curUid = normalizeUid(curUidRaw);
  if (!storage) return null;

  // Always drop un-namespaced legacy v1 drafts on shared machines
  try {
    storage.removeItem(LEGACY_DRAFT_KEY);
  } catch {
    // ignore
  }

  // Guests can NEVER read any logged-in user's persisted draft
  if (!curUid) {
    return null;
  }

  const key = composeDraftKeyForUid(curUid);
  let raw: string | null = null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<ComposeDraftData> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !curUid ||
      parsed.uid !== curUid ||
      typeof parsed.expiresAt !== 'number' ||
      !Number.isFinite(parsed.expiresAt) ||
      nowMs > parsed.expiresAt
    ) {
      storage.removeItem(key);
      return null;
    }

    return {
      uid: curUid,
      postKind: parsed.postKind === 'moment' || parsed.postKind === 'article' ? parsed.postKind : undefined,
      topicId: typeof parsed.topicId === 'string' ? parsed.topicId : undefined,
      blockId: typeof parsed.blockId === 'string' ? parsed.blockId : '',
      title: typeof parsed.title === 'string' ? parsed.title : '',
      content: typeof parsed.content === 'string' ? parsed.content : '',
      isAnonymous: Boolean(parsed.isAnonymous),
      visibility:
        parsed.visibility === 'private' || parsed.visibility === 'selected' ? parsed.visibility : 'public',
      allowedUserIdsText: typeof parsed.allowedUserIdsText === 'string' ? parsed.allowedUserIdsText : '',
      pollEnabled: Boolean(parsed.pollEnabled),
      pollMultiple: parsed.pollMultiple === true,
      pollQuestion: typeof parsed.pollQuestion === 'string' ? parsed.pollQuestion : '',
      pollOptions: Array.isArray(parsed.pollOptions)
        ? parsed.pollOptions.filter((v): v is string => typeof v === 'string')
        : ['', ''],
      pollExpiresHours: [24, 72, 168, 720].includes(Number(parsed.pollExpiresHours)) ? Number(parsed.pollExpiresHours) : 0,
      slug: typeof parsed.slug === 'string' ? parsed.slug : '',
      seriesName: typeof parsed.seriesName === 'string' ? parsed.seriesName : '',
      tagsText: typeof parsed.tagsText === 'string' ? parsed.tagsText : '',
      scheduledAtLocal: typeof parsed.scheduledAtLocal === 'string' ? parsed.scheduledAtLocal : '',
      seoMetaTitle: typeof parsed.seoMetaTitle === 'string' ? parsed.seoMetaTitle : '',
      seoMetaDescription: typeof parsed.seoMetaDescription === 'string' ? parsed.seoMetaDescription : '',
      seoKeywords: typeof parsed.seoKeywords === 'string' ? parsed.seoKeywords : '',
      tocEnabled: parsed.tocEnabled !== false,
      updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : nowMs,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      // ignore
    }
    return null;
  }
}

export function writeIsolatedComposeDraft(
  curUidRaw: string | null | undefined,
  draft: ComposeDraftInput,
  storage: Storage | null = safeStorage(),
  nowMs: number = Date.now(),
  ttlMs: number = DRAFT_TTL_MS
): ComposeDraftData | null {
  const curUid = normalizeUid(curUidRaw);
  if (!curUid || !storage) return null;

  // Never persist anonymous or non-public drafts in plaintext localStorage
  if (draft.isAnonymous || draft.visibility !== 'public') {
    try {
      storage.removeItem(composeDraftKeyForUid(curUid));
    } catch {
      // ignore
    }
    return null;
  }

  const payload: ComposeDraftData = {
    ...draft,
    uid: curUid,
    updatedAt: nowMs,
    expiresAt: nowMs + Math.max(60_000, ttlMs),
  };

  try {
    storage.setItem(composeDraftKeyForUid(curUid), JSON.stringify(payload));
    return payload;
  } catch {
    return null;
  }
}

export function clearIsolatedComposeDraft(
  uidRaw: string | null | undefined,
  storage: Storage | null = safeStorage()
): void {
  if (!storage) return;
  const uid = normalizeUid(uidRaw);
  try {
    if (uid) {
      storage.removeItem(composeDraftKeyForUid(uid));
    }
    storage.removeItem(LEGACY_DRAFT_KEY);
  } catch {
    // ignore
  }
}

export function purgeForeignComposeDrafts(
  keepUidRaw: string | null | undefined,
  storage: Storage | null = safeStorage()
): void {
  if (!storage) return;
  const keepKey = normalizeUid(keepUidRaw) ? composeDraftKeyForUid(normalizeUid(keepUidRaw)!) : null;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (!k) continue;
      if (k === LEGACY_DRAFT_KEY || (k.startsWith(DRAFT_KEY_PREFIX) && k !== keepKey)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      storage.removeItem(k);
    }
  } catch {
    // ignore
  }
}

export const usePrefsStore = defineStore('prefs', () => {
  const storage = safeStorage();
  let savedTheme = storage?.getItem(THEME_STORAGE_KEY);
  if (savedTheme !== 'light' && savedTheme !== 'dark') {
    const legacyTheme = storage?.getItem(LEGACY_THEME_STORAGE_KEY);
    if (legacyTheme === 'light' || legacyTheme === 'dark') {
      savedTheme = legacyTheme;
      try {
        storage?.setItem(THEME_STORAGE_KEY, legacyTheme);
        storage?.removeItem(LEGACY_THEME_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
  }
  const hasExplicitTheme = ref<boolean>(savedTheme === 'light' || savedTheme === 'dark');
  const osPrefersDark =
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const themePref = ref<ThemePreference>(
    savedTheme === 'dark' || savedTheme === 'light'
      ? savedTheme
      : osPrefersDark
        ? 'dark'
        : 'light'
  );
  const siteDefaultTheme = ref<SiteTheme>('light');
  const reduceMotion = ref<boolean>(storage?.getItem(MOTION_STORAGE_KEY) === 'reduce');
  const osReducedMotion = ref<boolean>(prefersReducedMotionMedia());
  const osReducedTransparency = ref<boolean>(prefersReducedTransparencyMedia());

  const savedPerf = storage?.getItem(PERF_STORAGE_KEY);
  const perfMode = ref<PerfMode>(
    savedPerf === 'high' || savedPerf === 'low' || savedPerf === 'auto' ? savedPerf : 'auto'
  );
  const detectedTier = ref<PerfTier>(detectHardwarePerfTier());
  const fpsDowngraded = ref<boolean>(false);
  const systemNotificationEnabled = ref<boolean>(storage?.getItem(SYS_NOTIF_STORAGE_KEY) !== 'off');

  const resolvedTheme = computed<SiteTheme>(() => themePref.value);

  const resolvedPerfTier = computed<PerfTier>(() => {
    if (perfMode.value === 'high') return 'high';
    if (perfMode.value === 'low') return 'low';
    if (!fpsDowngraded.value) return detectedTier.value;
    if (detectedTier.value === 'high') return 'balanced';
    return 'low';
  });

  const glassEnabled = computed<boolean>(() => {
    if (resolvedPerfTier.value === 'low') return false;
    if (!supportsBackdropFilter()) return false;
    if (osReducedTransparency.value) return false;
    return true;
  });

  const motionReduced = computed(() =>
    reduceMotion.value || osReducedMotion.value || resolvedPerfTier.value === 'low'
  );
  const richMotionEnabled = computed(() => !motionReduced.value && resolvedPerfTier.value === 'high');

  function applyDomTheme(): void {
    if (typeof document === 'undefined') return;
    const mode = resolvedTheme.value;
    const tier = resolvedPerfTier.value;
    const root = document.documentElement;
    root.classList.toggle('dark', mode === 'dark');
    root.setAttribute('data-theme', mode);
    root.setAttribute('theme-mode', mode);
    root.setAttribute('data-perf', tier);
    root.setAttribute('data-glass', glassEnabled.value ? 'on' : 'off');
    if (motionReduced.value) {
      root.setAttribute('data-motion', 'reduce');
    } else if (tier === 'balanced') {
      root.setAttribute('data-motion', 'reduced');
    } else {
      root.removeAttribute('data-motion');
    }
    const themeColor = mode === 'dark' ? '#0f0f12' : '#ffffff';
    const themeMetas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
    for (const meta of themeMetas) {
      meta.setAttribute('content', themeColor);
    }
  }

  let themeTransitionTimer: number | null = null;
  let activeViewTransition: { skipTransition?: () => void } | null = null;
  let themeAnimSeq = 0;

  function setTheme(pref: ThemePreference, origin?: { x: number; y: number }): void {
    hasExplicitTheme.value = true;
    const changed = themePref.value !== pref;
    themePref.value = pref;
    try {
      safeStorage()?.setItem(THEME_STORAGE_KEY, pref);
    } catch {
      // ignore
    }

    if (typeof document === 'undefined' || !changed) {
      applyDomTheme();
      return;
    }

    const prefersReduce =
      reduceMotion.value ||
      osReducedMotion.value ||
      resolvedPerfTier.value === 'low';

    const docWithVT = document as Document & {
      startViewTransition?: (cb: () => void) => {
        ready: Promise<void>;
        finished: Promise<void>;
        skipTransition?: () => void;
      };
    };

    if (!prefersReduce && richMotionEnabled.value && typeof docWithVT.startViewTransition === 'function') {
      const root = document.documentElement;
      const x = origin?.x ?? window.innerWidth / 2;
      const y = origin?.y ?? window.innerHeight / 2;
      const endRadius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));

      try {
        activeViewTransition?.skipTransition?.();
      } catch {
        // ignore if previous transition already finished
      }
      const seq = ++themeAnimSeq;
      const transition = docWithVT.startViewTransition(() => {
        applyDomTheme();
      });
      activeViewTransition = transition;
      transition.finished.finally(() => {
        if (activeViewTransition === transition) activeViewTransition = null;
      }).catch(() => {});

      transition.ready
        .then(() => {
          if (seq !== themeAnimSeq) return;
          root.animate(
            {
              clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${endRadius}px at ${x}px ${y}px)`],
            },
            {
              duration: 380,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
              pseudoElement: '::view-transition-new(root)',
            }
          );
        })
        .catch(() => {});
      return;
    }

    if (!prefersReduce) {
      const root = document.documentElement;
      root.classList.add('ds-theme-transitioning');
      if (themeTransitionTimer !== null) window.clearTimeout(themeTransitionTimer);
      themeTransitionTimer = window.setTimeout(() => {
        root.classList.remove('ds-theme-transitioning');
        themeTransitionTimer = null;
      }, 320);
    }

    applyDomTheme();
  }

  function cycleTheme(event?: MouseEvent): void {
    const origin =
      event && typeof event.clientX === 'number' && typeof event.clientY === 'number'
        ? { x: event.clientX, y: event.clientY }
        : undefined;
    setTheme(themePref.value === 'dark' ? 'light' : 'dark', origin);
  }

  function syncSiteDefaultTheme(theme: SiteTheme | undefined): void {
    if (theme === 'light' || theme === 'dark') {
      const prevSiteTheme = siteDefaultTheme.value;
      const prevPref = themePref.value;
      siteDefaultTheme.value = theme;
      if (!hasExplicitTheme.value) {
        const osDark =
          typeof window !== 'undefined' &&
          Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
        themePref.value = osDark ? 'dark' : theme;
      }
      if (prevSiteTheme !== theme || prevPref !== themePref.value) {
        applyDomTheme();
      }
    }
  }

  function setReduceMotion(enabled: boolean): void {
    reduceMotion.value = enabled;
    try {
      const s = safeStorage();
      if (enabled) s?.setItem(MOTION_STORAGE_KEY, 'reduce');
      else s?.removeItem(MOTION_STORAGE_KEY);
    } catch {
      // ignore
    }
    applyDomTheme();
  }

  function setPerfMode(mode: PerfMode): void {
    perfMode.value = mode;
    if (mode !== 'auto') {
      fpsDowngraded.value = false;
    }
    try {
      const s = safeStorage();
      if (mode === 'auto') s?.removeItem(PERF_STORAGE_KEY);
      else s?.setItem(PERF_STORAGE_KEY, mode);
    } catch {
      // ignore
    }
    applyDomTheme();
  }

  function cyclePerfMode(): void {
    const order: PerfMode[] = ['auto', 'high', 'low'];
    const next = order[(order.indexOf(perfMode.value) + 1) % order.length] ?? 'auto';
    setPerfMode(next);
  }

  let listenerInitialized = false;
  const mediaCleanupFns: Array<() => void> = [];
  let stopFpsProbe: (() => void) | null = null;

  function initThemeListener(): void {
    applyDomTheme();
    if (listenerInitialized || typeof window === 'undefined') return;
    listenerInitialized = true;

    const syncOsColorScheme = () => {
      if (!hasExplicitTheme.value) {
        const osDark = Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
        themePref.value = osDark ? 'dark' : siteDefaultTheme.value;
        applyDomTheme();
      }
    };
    try {
      const colorMq = window.matchMedia('(prefers-color-scheme: dark)');
      colorMq.addEventListener?.('change', syncOsColorScheme);
      mediaCleanupFns.push(() => colorMq.removeEventListener?.('change', syncOsColorScheme));
    } catch {
      // ignore unsupported media query
    }

    const syncOsMediaPrefs = () => {
      osReducedMotion.value = prefersReducedMotionMedia();
      osReducedTransparency.value = prefersReducedTransparencyMedia();
      applyDomTheme();
    };
    const queries = [
      '(prefers-reduced-motion: reduce)',
      '(prefers-reduced-transparency: reduce)',
      '(prefers-contrast: more)',
    ];
    for (const q of queries) {
      try {
        const mq = window.matchMedia(q);
        mq.addEventListener?.('change', syncOsMediaPrefs);
        mediaCleanupFns.push(() => mq.removeEventListener?.('change', syncOsMediaPrefs));
      } catch {
        // ignore unsupported media query
      }
    }

    if (perfMode.value === 'auto' && detectedTier.value !== 'low') {
      stopFpsProbe = startRuntimeFpsProbe(() => {
        if (perfMode.value === 'auto' && !fpsDowngraded.value) {
          fpsDowngraded.value = true;
          applyDomTheme();
        }
      });
    }
  }

  function cleanupThemeListener(): void {
    while (mediaCleanupFns.length > 0) {
      const fn = mediaCleanupFns.pop();
      fn?.();
    }
    if (stopFpsProbe) {
      stopFpsProbe();
      stopFpsProbe = null;
    }
    if (themeTransitionTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(themeTransitionTimer);
      themeTransitionTimer = null;
    }
    listenerInitialized = false;
  }

  // Strict user-isolated compose draft API
  function readComposeDraft(curUid: string | null | undefined): ComposeDraftData | null {
    return readIsolatedComposeDraft(curUid);
  }

  function saveComposeDraft(
    curUid: string | null | undefined,
    draft: ComposeDraftInput
  ): ComposeDraftData | null {
    return writeIsolatedComposeDraft(curUid, draft);
  }

  function clearComposeDraft(uid: string | null | undefined): void {
    clearIsolatedComposeDraft(uid);
  }

  function setSystemNotificationEnabled(enabled: boolean): void {
    systemNotificationEnabled.value = Boolean(enabled);
    try {
      storage?.setItem(SYS_NOTIF_STORAGE_KEY, enabled ? 'on' : 'off');
    } catch {
      // ignore storage errors
    }
  }

  function purgeOtherDrafts(keepUid: string | null | undefined): void {
    purgeForeignComposeDrafts(keepUid);
  }

  return {
    themePref,
    siteDefaultTheme,
    resolvedTheme,
    reduceMotion,
    motionReduced,
    perfMode,
    resolvedPerfTier,
    glassEnabled,
    richMotionEnabled,
    systemNotificationEnabled,
    setTheme,
    cycleTheme,
    syncSiteDefaultTheme,
    setReduceMotion,
    setPerfMode,
    cyclePerfMode,
    setSystemNotificationEnabled,
    initThemeListener,
    cleanupThemeListener,
    readComposeDraft,
    saveComposeDraft,
    clearComposeDraft,
    purgeOtherDrafts,
  };
});
