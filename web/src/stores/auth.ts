import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import {
  canAdminCap,
  hasPerm,
  parsePerm,
  type AdminCapKey,
  type PermFlag,
} from '@shared/permissions';
import { api, clearApiCache, registerSessionExpiredHandler, type SessionUser } from '@web/api/client';
import { usePrefsStore } from './prefs';
import { useSiteStore } from './site';

export type AuthModalTab = 'login' | 'register' | 'reset';

export const useAuthStore = defineStore('auth', () => {
  const user = ref<SessionUser | null>(null);
  const permissionsRaw = ref<string>('0');
  const initialized = ref(false);
  const loading = ref(false);

  /**
   * Distinguished from explicitLogout() (fixes CODE-REVIEW P1-6):
   * When a background API returns 401, we set `sessionExpired = true` and open
   * the re-login modal WITHOUT wiping active compose drafts.
   */
  const sessionExpired = ref(false);
  const sessionExpiredNotice = ref('');
  const lastKnownUid = ref<string | null>(null);

  const authModalOpen = ref(false);
  const authModalTab = ref<AuthModalTab>('login');
  const pendingAdminPath = ref('');
  const pendingInviteCode = ref('');
  let sessionPromise: Promise<SessionUser | null> | null = null;

  const isLoggedIn = computed(() => Boolean(user.value && !sessionExpired.value));
  const currentUid = computed<string | null>(() => user.value?.id ?? null);
  const permMask = computed<bigint>(() => parsePerm(user.value?.permissions ?? permissionsRaw.value));

  function can(flag: PermFlag): boolean {
    if (!user.value || sessionExpired.value) return false;
    return hasPerm(permMask.value, flag);
  }

  /**
   * Unified admin capability gate backed directly by `@shared/permissions` (fixes P1-8).
   */
  function canAdmin(cap: AdminCapKey): boolean {
    if (!user.value || sessionExpired.value) return false;
    return canAdminCap(permMask.value, cap, user.value.role ?? null);
  }

  function invalidateBootstrapSafely(): void {
    try {
      useSiteStore().invalidateBootstrap();
    } catch {
      // Ignore if Pinia site store is unavailable in isolated unit tests
    }
  }

  function applySessionUser(nextUser: SessionUser | null, nextPerms?: string): void {
    const prefs = usePrefsStore();
    if (nextUser) {
      const prevUid = lastKnownUid.value;
      if (prevUid && prevUid !== nextUser.id) {
        // Switching accounts on a shared machine: clear previous user's foreign drafts
        prefs.purgeOtherDrafts(nextUser.id);
        clearApiCache();
      }
      user.value = nextUser;
      permissionsRaw.value = nextPerms ?? nextUser.permissions ?? '0';
      lastKnownUid.value = nextUser.id;
      sessionExpired.value = false;
      sessionExpiredNotice.value = '';
    } else {
      if (user.value !== null) {
        clearApiCache();
      }
      user.value = null;
      permissionsRaw.value = '0';
    }
    initialized.value = true;
  }

  /**
   * Called on unexpected HTTP 401 from API client.
   * NEVER clears compose drafts (P1-6). Preserves editor state and prompts re-login.
   */
  function markSessionExpired(notice?: string): void {
    invalidateBootstrapSafely();
    clearApiCache();
    if (!user.value && !lastKnownUid.value) {
      openAuthModal('login', notice || '请先登录');
      return;
    }
    sessionExpired.value = true;
    sessionExpiredNotice.value = notice || '登录会话已过期，请重新登录';
    authModalTab.value = 'login';
    authModalOpen.value = true;
  }

  function openAuthModal(tab: AuthModalTab = 'login', notice = ''): void {
    authModalTab.value = tab;
    if (!sessionExpired.value) {
      sessionExpiredNotice.value = notice;
    }
    authModalOpen.value = true;
  }

  function closeAuthModal(): void {
    pendingAdminPath.value = '';
    authModalOpen.value = false;
    if (!sessionExpired.value) {
      sessionExpiredNotice.value = '';
    }
  }

  async function fetchSession(): Promise<SessionUser | null> {
    if (sessionPromise) return sessionPromise;
    loading.value = true;
    sessionPromise = (async () => {
      try {
        const res = await api.getSession();
        applySessionUser(res.user ?? null, res.permissions);
        return user.value;
      } catch {
        initialized.value = true;
        return null;
      } finally {
        loading.value = false;
        sessionPromise = null;
      }
    })();
    return sessionPromise;
  }

  async function login(account: string, password: string, remember = true): Promise<SessionUser> {
    loading.value = true;
    try {
      const res = await api.login({ account: account.trim(), password, remember });
      invalidateBootstrapSafely();
      applySessionUser(res.user, res.permissions);
      pendingInviteCode.value = '';
      authModalOpen.value = false;
      return res.user;
    } finally {
      loading.value = false;
    }
  }

  async function sendPhoneCode(
    phone: string,
    purpose?: 'register' | 'reset'
  ): Promise<{
    sent: boolean;
    expiresIn: number;
    resendAfter: number;
    devCode?: string;
  }> {
    return api.sendPhoneCode(phone.trim(), purpose);
  }

  async function resetPassword(payload: {
    phone: string;
    code: string;
    newPassword: string;
  }): Promise<{ reset?: boolean; updated?: boolean }> {
    loading.value = true;
    try {
      return await api.resetPassword({
        phone: payload.phone.trim(),
        code: payload.code.trim(),
        newPassword: payload.newPassword,
      });
    } finally {
      loading.value = false;
    }
  }

  async function register(payload: {
    name: string;
    username?: string;
    phone?: string;
    smsCode?: string;
    email?: string;
    emailCode?: string;
    password: string;
    inviteCode?: string;
    remember?: boolean;
  }): Promise<SessionUser> {
    loading.value = true;
    try {
      const phone = payload.phone?.trim();
      const smsCode = payload.smsCode?.trim();
      const email = payload.email?.trim().toLowerCase();
      const emailCode = payload.emailCode?.trim();
      const res = await api.register({
        name: payload.name.trim(),
        ...(payload.username ? { username: payload.username.trim().toLowerCase() } : {}),
        ...(phone ? { phone } : {}),
        ...(smsCode ? { smsCode } : {}),
        ...(email ? { email } : {}),
        ...(emailCode ? { emailCode } : {}),
        password: payload.password,
        ...(payload.inviteCode?.trim() ? { inviteCode: payload.inviteCode.trim() } : {}),
        ...(payload.remember !== undefined ? { remember: payload.remember } : {}),
      });
      invalidateBootstrapSafely();
      applySessionUser(res.user, res.permissions);
      pendingInviteCode.value = '';
      authModalOpen.value = false;
      return res.user;
    } finally {
      loading.value = false;
    }
  }

  /** 自助修改昵称 / @handle / 头像 / 邮件提醒 */
  async function updateProfile(payload: {
    nickname?: string;
    username?: string;
    emailNotifyReply?: boolean;
    avatarMediaId?: string | null;
  }): Promise<SessionUser> {
    const owner = currentUid.value;
    const res = await api.updateProfile(payload);
    // An old save must not sign the previous reader back in or purge the new reader's draft.
    if (isLoggedIn.value && currentUid.value === owner && res.user.id === owner) {
      applySessionUser(res.user, res.user.permissions ?? permissionsRaw.value);
    }
    return res.user;
  }

  /**
   * Explicit user-initiated logout: revokes server session AND clears persisted compose drafts
   * so the next user on a shared computer cannot read them (P1-6 + P1-7).
   */
  async function explicitLogout(): Promise<void> {
    const prevUid = user.value?.id ?? lastKnownUid.value;
    const prefs = usePrefsStore();
    try {
      await api.logout();
    } catch {
      // Clear local auth state even if network fails
    } finally {
      invalidateBootstrapSafely();
      prefs.clearComposeDraft(prevUid);
      prefs.purgeOtherDrafts(null);
      clearApiCache();
      user.value = null;
      permissionsRaw.value = '0';
      lastKnownUid.value = null;
      pendingAdminPath.value = '';
      sessionExpired.value = false;
      sessionExpiredNotice.value = '';
      pendingInviteCode.value = '';
      try {
        const site = useSiteStore();
        site.unreadMessages = 0;
        site.unreadNotifications = 0;
        site.wallBlocked = site.config.loginWall === 'hard';
      } catch {
        // Ignore if Pinia site store is unavailable in isolated unit tests
      }
    }
  }

  function updateLocalExpLevel(patch: {
    exp?: number;
    level?: number;
    checkedInToday?: boolean;
    lastCheckinDate?: string | null;
    checkinStreak?: number;
    totalCheckins?: number;
    todayLuck?: number | null;
    todayLuckTier?: string;
    dailyQuote?: string | null;
  }): void {
    if (!user.value) return;
    user.value = {
      ...user.value,
      ...(patch.exp !== undefined ? { exp: patch.exp } : {}),
      ...(patch.level !== undefined ? { level: patch.level } : {}),
      ...(patch.checkedInToday !== undefined ? { checkedInToday: patch.checkedInToday } : {}),
      ...(patch.lastCheckinDate !== undefined ? { lastCheckinDate: patch.lastCheckinDate } : {}),
      ...(patch.checkinStreak !== undefined ? { checkinStreak: patch.checkinStreak } : {}),
      ...(patch.totalCheckins !== undefined ? { totalCheckins: patch.totalCheckins } : {}),
      ...(patch.todayLuck !== undefined ? { todayLuck: patch.todayLuck } : {}),
      ...(patch.todayLuckTier !== undefined ? { todayLuckTier: patch.todayLuckTier } : {}),
      ...(patch.dailyQuote !== undefined ? { dailyQuote: patch.dailyQuote } : {}),
    };
  }

  // Bind API 401 callback once
  registerSessionExpiredHandler(({ message }) => {
    markSessionExpired(message);
  });

  return {
    user,
    permissionsRaw,
    initialized,
    loading,
    sessionExpired,
    sessionExpiredNotice,
    lastKnownUid,
    authModalOpen,
    authModalTab,
    pendingAdminPath,
    pendingInviteCode,
    isLoggedIn,
    currentUid,
    permMask,
    can,
    canAdmin,
    applySessionUser,
    markSessionExpired,
    openAuthModal,
    closeAuthModal,
    fetchSession,
    login,
    sendPhoneCode,
    resetPassword,
    register,
    updateProfile,
    explicitLogout,
    updateLocalExpLevel,
  };
});
