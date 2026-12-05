import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type { PostVisibility, SiteTheme } from '@shared/constants';

export type ThemePreference = 'light' | 'dark';

const THEME_STORAGE_KEY = 'rippling.theme.v2';
const MOTION_STORAGE_KEY = 'rippling.motion.v2';
const DRAFT_KEY_PREFIX = 'rippling.compose.draft.v2:';
const LEGACY_DRAFT_KEY = 'rippling.compose.draft.v1';
const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface ComposeDraftData {
  uid: string;
  blockId: string;
  title: string;
  content: string;
  isAnonymous: boolean;
  visibility: PostVisibility;
  allowedUserIdsText: string;
  pollEnabled: boolean;
  pollQuestion: string;
  pollOptions: string[];
  pollExpiresHours: number;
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
      blockId: typeof parsed.blockId === 'string' ? parsed.blockId : '',
      title: typeof parsed.title === 'string' ? parsed.title : '',
      content: typeof parsed.content === 'string' ? parsed.content : '',
      isAnonymous: Boolean(parsed.isAnonymous),
      visibility:
        parsed.visibility === 'private' || parsed.visibility === 'selected' ? parsed.visibility : 'public',
      allowedUserIdsText: typeof parsed.allowedUserIdsText === 'string' ? parsed.allowedUserIdsText : '',
      pollEnabled: Boolean(parsed.pollEnabled),
      pollQuestion: typeof parsed.pollQuestion === 'string' ? parsed.pollQuestion : '',
      pollOptions: Array.isArray(parsed.pollOptions)
        ? parsed.pollOptions.filter((v): v is string => typeof v === 'string')
        : ['', ''],
      pollExpiresHours: Number.isFinite(Number(parsed.pollExpiresHours)) ? Number(parsed.pollExpiresHours) : 72,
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
  const savedTheme = storage?.getItem(THEME_STORAGE_KEY);
  const hasExplicitTheme = ref<boolean>(savedTheme === 'light' || savedTheme === 'dark');
  const themePref = ref<ThemePreference>(savedTheme === 'dark' ? 'dark' : 'light');
  const siteDefaultTheme = ref<SiteTheme>('light');
  const reduceMotion = ref<boolean>(storage?.getItem(MOTION_STORAGE_KEY) === 'reduce');

  const resolvedTheme = computed<SiteTheme>(() => themePref.value);

  function applyDomTheme(): void {
    if (typeof document === 'undefined') return;
    const mode = resolvedTheme.value;
    const root = document.documentElement;
    root.classList.toggle('dark', mode === 'dark');
    root.setAttribute('data-theme', mode);
    root.setAttribute('theme-mode', mode);
    if (reduceMotion.value) {
      root.setAttribute('data-motion', 'reduce');
    } else {
      root.removeAttribute('data-motion');
    }
  }

  function setTheme(pref: ThemePreference): void {
    hasExplicitTheme.value = true;
    themePref.value = pref;
    try {
      safeStorage()?.setItem(THEME_STORAGE_KEY, pref);
    } catch {
      // ignore
    }
    applyDomTheme();
  }

  function cycleTheme(): void {
    setTheme(themePref.value === 'dark' ? 'light' : 'dark');
  }

  function syncSiteDefaultTheme(theme: SiteTheme | undefined): void {
    if (theme === 'light' || theme === 'dark') {
      siteDefaultTheme.value = theme;
      if (!hasExplicitTheme.value) {
        themePref.value = theme;
      }
      applyDomTheme();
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

  function initThemeListener(): void {
    applyDomTheme();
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

  function purgeOtherDrafts(keepUid: string | null | undefined): void {
    purgeForeignComposeDrafts(keepUid);
  }

  return {
    themePref,
    siteDefaultTheme,
    resolvedTheme,
    reduceMotion,
    setTheme,
    cycleTheme,
    syncSiteDefaultTheme,
    setReduceMotion,
    initThemeListener,
    readComposeDraft,
    saveComposeDraft,
    clearComposeDraft,
    purgeOtherDrafts,
  };
});
