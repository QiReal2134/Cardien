<script setup lang="ts">
import { usePageEnd } from '@web/composables/usePageEnd';
import { useReadingPosition } from '@web/composables/useReadingPosition';
import { confirmAction } from '@web/composables/useConfirm';
import { computed, defineAsyncComponent, nextTick, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { api, ApiError, uploadFileToPresignedUrl, type PostItem } from '@web/api/client';
import { compressImageForUpload } from '@web/utils/image-compress';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import { computeLevelInfo } from '@shared/levels';
import { isPluginEnabled } from '@shared/plugins';
import { extractPlainExcerpt, sanitizeUrl } from '@web/utils/text';
import { formatRelativeTime } from '@web/utils/format';
import {
  getNotificationPermission,
  isSystemNotificationSupported,
  requestNotificationPermission,
} from '@web/utils/system-notification';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import { CustomTitleBadges } from '@web/installed';
import VerifiedBadges from '@web/components/VerifiedBadges.vue';
import IconSvg from '@web/components/IconSvg.vue';

const UserProfileModal = defineAsyncComponent(() => import('@web/components/UserProfileModal.vue'));
const InviteView = defineAsyncComponent(() => import('./InviteView.vue'));

type SpaceTab = 'posts' | 'saved' | 'liked' | 'settings';
type SortMode = 'latest' | 'likes' | 'views';

const DEFAULT_ME_BANNER_URL = '/me-bg-default.jpg';

const router = useRouter();
const auth = useAuthStore();
const prefs = usePrefsStore();
const site = useSiteStore();
const levelsEnabled = computed(() => site.isPluginEnabled('levels'));
const checkinEnabled = computed(() => isPluginEnabled(site.config, 'checkin'));

const activeTab = ref<SpaceTab>('posts');
const postsFilter = ref<'all' | 'drafts'>('all');
const sortMode = ref<SortMode>('latest');
const searchText = ref('');
const visitorPreview = ref(false);

const items = ref<PostItem[]>([]);
const nextOffset = ref<number | null>(null);
const hasMore = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const errorMsg = ref('');

// Profile stats from /api/user/profile
const statsLoading = ref(false);
const postCount = ref(0);
const likeCount = ref(0);
const followerCount = ref(0);
const followingCount = ref(0);
const userBio = ref<string | null>(null);

// Tab indicator
const tabListRef = ref<HTMLElement | null>(null);
let loadSeq = 0;
let statsSeq = 0;
let oauthSeq = 0;
const loadMore = () => void loadList(false);
const { loadSentinel, moreError } = usePageEnd(loadMore);
const listEl = useReadingPosition({
  count: computed(() => items.value.length),
  busy: computed(() => loading.value || loadingMore.value),
  hasMore, moreError, loadMore,
  controls: { activeTab, postsFilter, sortMode, searchText },
});

let isUnmounted = false;

// Settings: Profile form
const profileNickname = ref('');
const profileUsername = ref('');
const profileError = ref('');
const profileSubmitting = ref(false);
const avatarUploading = ref(false);
const avatarInputRef = ref<HTMLInputElement | null>(null);

// Settings: Password form
const currentPassword = ref('');
const newPassword = ref('');
const pwdError = ref('');
const pwdSubmitting = ref(false);

// Settings: Email & OAuth
const bindEmailAddress = ref('');
const bindEmailCode = ref('');
const bindEmailSending = ref(false);
const bindEmailSaving = ref(false);
const bindEmailError = ref('');
const emailNotifySaving = ref(false);
const oauthProviders = ref<Array<{ id: string; label: string }>>([]);
const oauthAccounts = ref<Array<{ id: string; provider: string; providerUsername?: string | null; providerEmail?: string | null }>>([]);
const unbindingIds = ref(new Set<string>());

const visibleTabs = [
  { key: 'posts', label: '帖子' },
  { key: 'saved', label: '收藏' },
  { key: 'liked', label: '点赞' },
  { key: 'settings', label: '设置' },
] as const;

const profileStats = computed(() => [
  { label: '关注', count: followingCount.value },
  { label: '粉丝', count: followerCount.value },
  { label: '获赞', count: likeCount.value },
  { label: '已发布', count: postCount.value },
]);

const perfLabel = computed(() => {
  const tierMap = { high: '高', balanced: '均衡', low: '流畅' } as const;
  if (prefs.perfMode === 'auto') {
    return `视效：自动(${tierMap[prefs.resolvedPerfTier]})`;
  }
  return prefs.perfMode === 'high' ? '视效：极致' : '视效：流畅';
});

const notifPermState = ref(getNotificationPermission());
const sysNotifSupported = isSystemNotificationSupported();

const sysNotifLabel = computed(() => {
  if (!sysNotifSupported) return '系统通知：不支持';
  if (notifPermState.value === 'denied') return '系统通知：已禁用';
  if (!prefs.systemNotificationEnabled) return '系统通知：关闭';
  return notifPermState.value === 'granted' ? '系统通知：开启' : '系统通知：待授权';
});

async function toggleSystemNotification() {
  if (!sysNotifSupported) {
    site.notify('当前浏览器不支持系统通知', 'info');
    return;
  }
  const current = getNotificationPermission();
  notifPermState.value = current;
  if (current === 'denied') {
    site.notify('浏览器已禁止通知权限，请在浏览器设置中开启', 'warning');
    return;
  }
  if (current === 'default') {
    const nextPerm = await requestNotificationPermission();
    notifPermState.value = nextPerm;
    if (nextPerm === 'granted') {
      prefs.setSystemNotificationEnabled(true);
      site.notify('已开启新消息系统通知', 'success');
    } else if (nextPerm === 'denied') {
      site.notify('通知权限未授予', 'warning');
    }
    return;
  }
  const nextEnabled = !prefs.systemNotificationEnabled;
  prefs.setSystemNotificationEnabled(nextEnabled);
}

const levelInfo = computed(() =>
  levelsEnabled.value && auth.user ? computeLevelInfo(auth.user.exp ?? 0, auth.user.level ?? 1) : null
);

const usernameCooldownDays = computed(() => {
  const changedAt = auth.user?.usernameChangedAt;
  if (!changedAt) return 0;
  const ms = Date.parse(changedAt);
  if (!Number.isFinite(ms)) return 0;
  const remain = Math.ceil((ms + 30 * 86400_000 - Date.now()) / 86400_000);
  return Math.max(0, remain);
});

const myTotalViews = ref(0);

const emptyListMessage = computed(() => {
  if (searchText.value.trim()) return '未找到帖子';
  if (activeTab.value === 'saved') return '暂无收藏';
  if (activeTab.value === 'liked') return '暂无点赞';
  return postsFilter.value === 'drafts' ? '暂无草稿或定时发布' : '暂无帖子';
});

const visibleItems = computed(() => {
  // Show pinned posts once, ahead of the timeline only in its default order.
  if (activeTab.value !== 'posts' || sortMode.value !== 'latest' || searchText.value.trim()) return items.value;
  return [...items.value.filter(p => p.isPinned), ...items.value.filter(p => !p.isPinned)];
});

let searchTimer: number | undefined;
watch(searchText, () => {
  if (resettingAuth || !auth.isLoggedIn || activeTab.value === 'settings') return;
  ++loadSeq;
  loading.value = true;
  errorMsg.value = '';
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => void loadList(), 300);
});
watch([sortMode, postsFilter], () => { if (!resettingAuth && auth.isLoggedIn) void loadList(); });

function selectTab(tab: SpaceTab) {
  if (tab === activeTab.value) return;
  ++loadSeq;
  window.clearTimeout(searchTimer);
  activeTab.value = tab;
  void nextTick(() => tabListRef.value?.querySelector('[aria-selected="true"]')
    ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }));
  if (tab === 'settings') {
    syncProfileInputs();
    void loadOauthSettings();
  } else {
    void loadList(true);
  }
}

function syncProfileInputs() {
  profileNickname.value = auth.user?.name ?? '';
  profileUsername.value = auth.user?.username ?? '';
  profileError.value = '';
}

function appendUniquePosts(prev: PostItem[], incoming: PostItem[]): PostItem[] {
  const seen = new Set(prev.map((p) => p.id));
  const next = [...prev];
  for (const p of incoming) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      next.push(p);
    }
  }
  return next;
}

async function loadStats() {
  const uid = auth.user?.id;
  if (!auth.isLoggedIn || !uid) return;
  const seq = ++statsSeq;
  statsLoading.value = true;
  try {
    const res = await api.getUserProfile(uid);
    if (seq !== statsSeq) return;
    postCount.value = res.stats?.posts ?? 0;
    likeCount.value = res.stats?.likes ?? 0;
    followerCount.value = res.followerCount ?? res.stats?.followerCount ?? 0;
    followingCount.value = res.followingCount ?? res.stats?.followingCount ?? 0;
    userBio.value = res.user?.bio ?? null;
    myTotalViews.value = res.totalViews ?? 0;
  } catch {
    // Silent fallback to local counts
  } finally {
    if (seq === statsSeq) statsLoading.value = false;
  }
}

async function loadList(reset = true) {
  if (!auth.isLoggedIn || activeTab.value === 'settings') return;
  if (!reset && (loading.value || loadingMore.value || !hasMore.value)) return;
  moreError.value = '';

  const seq = ++loadSeq;
  if (reset) {
    window.clearTimeout(searchTimer);
    loading.value = true;
    loadingMore.value = false;
    errorMsg.value = '';
    nextOffset.value = null;
  } else {
    loadingMore.value = true;
  }

  try {
    const offset = reset ? 0 : (nextOffset.value ?? items.value.length);
    const query =
      activeTab.value === 'saved'
        ? { saved: 1, limit: 30, offset }
        : activeTab.value === 'liked'
          ? { liked: 1, limit: 30, offset }
          : postsFilter.value === 'drafts'
            ? { drafts: 1, limit: 30, offset }
            : { mine: 1, limit: 30, offset };
    const res = await api.listPosts({
      ...query, q: searchText.value.trim() || undefined, sort: sortMode.value,
    });
    if (seq !== loadSeq) return;
    const fetched = res.items || res.posts || [];
    const nextItems = reset ? fetched : appendUniquePosts(items.value, fetched);
    const added = reset ? nextItems.length : nextItems.length - items.value.length;
    items.value = nextItems;
    nextOffset.value = res.nextOffset ?? null;
    hasMore.value = Boolean(res.hasMore && res.nextOffset !== null && fetched.length > 0 && added > 0);
  } catch (err) {
    if (seq !== loadSeq) return;
    const message = err instanceof ApiError ? err.message : '加载失败';
    if (reset) errorMsg.value = message;
    else moreError.value = message;
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
}

async function handleSaveProfile() {
  if (!auth.user || profileSubmitting.value) return;
  profileError.value = '';

  const nextNickname = profileNickname.value.trim();
  const nextUsername = profileUsername.value.trim().toLowerCase();
  if (!nextNickname) {
    profileError.value = '昵称不能为空';
    return;
  }

  const payload: { nickname?: string; username?: string } = {};
  if (nextNickname !== auth.user.name) payload.nickname = nextNickname;
  if (nextUsername && nextUsername !== (auth.user.username ?? '')) payload.username = nextUsername;

  if (Object.keys(payload).length === 0) {
    site.notify('资料无变化', 'info');
    return;
  }

  const owner = auth.currentUid;
  const isCurrentOwner = () => !isUnmounted && auth.isLoggedIn && auth.currentUid === owner;

  profileSubmitting.value = true;
  try {
    await auth.updateProfile(payload);
    if (!isCurrentOwner()) return;
    site.notify('资料已更新', 'success');
  } catch (err) {
    if (isCurrentOwner()) {
      profileError.value = err instanceof ApiError ? err.message : '保存失败';
    }
  } finally {
    if (isCurrentOwner()) profileSubmitting.value = false;
  }
}

async function handleAvatarFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || !auth.user || avatarUploading.value) return;

  const owner = auth.currentUid;
  const isCurrentOwner = () => !isUnmounted && auth.currentUid === owner;

  profileError.value = '';
  avatarUploading.value = true;
  try {
    const compressed = await compressImageForUpload(file, {
      targetMaxBytes: 120 * 1024,
      maxDimension: 512,
      createPreviewUrl: false,
    });
    if (!isCurrentOwner()) return;
    const presign = await api.presignUpload({
      sha256: compressed.sha256,
      sizeBytes: compressed.sizeBytes,
      mimeType: compressed.mimeType,
      visibility: 'public',
      filename: `${compressed.sha256.slice(0, 12)}.${compressed.extension}`,
    });
    if (!isCurrentOwner()) return;

    if (!presign.deduplicated) {
      if (!presign.uploadUrl) throw new Error('服务端未返回上传地址');
      await uploadFileToPresignedUrl(
        presign.uploadUrl,
        compressed.blob,
        compressed.mimeType,
        undefined,
        presign.requiredHeaders
      );
      if (!isCurrentOwner()) return;
      const done = await api.completeUpload({ mediaId: presign.mediaId });
      if (!isCurrentOwner()) return;
      if (done.status === 'blocked') {
        profileError.value = done.message || '图片未通过安全审核';
        return;
      }
      if (done.status !== 'approved') {
        site.notify(done.message || '图片审核中', 'warning');
        return;
      }
    } else if (presign.status !== 'approved') {
      site.notify('图片审核中', 'warning');
      return;
    }

    await auth.updateProfile({ avatarMediaId: presign.mediaId });
    if (!isCurrentOwner()) return;
    site.notify('头像已更新', 'success');
  } catch (err) {
    if (isCurrentOwner()) {
      profileError.value = err instanceof Error ? err.message : '头像上传失败';
    }
  } finally {
    if (isCurrentOwner()) {
      avatarUploading.value = false;
    }
  }
}

async function handleResetAvatar() {
  if (!auth.user || !auth.user.avatarUrl || avatarUploading.value) return;
  const owner = auth.currentUid;
  const isCurrentOwner = () => !isUnmounted && auth.currentUid === owner;
  profileError.value = '';
  avatarUploading.value = true;
  try {
    await auth.updateProfile({ avatarMediaId: null });
    if (!isCurrentOwner()) return;
    site.notify('已恢复默认头像', 'success');
  } catch (err) {
    if (isCurrentOwner()) {
      profileError.value = err instanceof ApiError ? err.message : '操作失败';
    }
  } finally {
    if (isCurrentOwner()) {
      avatarUploading.value = false;
    }
  }
}

async function handleChangePassword() {
  if (!auth.user || pwdSubmitting.value) return;
  pwdError.value = '';
  if (!currentPassword.value || !newPassword.value) {
    pwdError.value = '请填写完整密码';
    return;
  }
  const owner = auth.currentUid;
  const isCurrentOwner = () => !isUnmounted && auth.isLoggedIn && auth.currentUid === owner;
  pwdSubmitting.value = true;
  try {
    await api.changePassword({
      currentPassword: currentPassword.value,
      newPassword: newPassword.value,
    });
    if (!isCurrentOwner()) return;
    currentPassword.value = '';
    newPassword.value = '';
    site.notify('密码已修改', 'success');
  } catch (err) {
    if (isCurrentOwner()) {
      pwdError.value = err instanceof ApiError ? err.message : '修改失败';
    }
  } finally {
    if (isCurrentOwner()) pwdSubmitting.value = false;
  }
}

async function loadOauthSettings() {
  if (!auth.isLoggedIn || !auth.currentUid || typeof api.listOAuthProviders !== 'function') return;
  const owner = auth.currentUid;
  const seq = ++oauthSeq;
  const isCurrent = () => !isUnmounted && seq === oauthSeq && auth.isLoggedIn && auth.currentUid === owner;
  try {
    const [pRes, aRes] = await Promise.all([api.listOAuthProviders(), api.listOAuthAccounts()]);
    if (!isCurrent()) return;
    oauthProviders.value = pRes.providers || [];
    oauthAccounts.value = aRes.accounts || [];
  } catch {
    /* ignore */
  }
}

async function handleSendBindEmailCode() {
  if (!auth.user || bindEmailSending.value) return;
  bindEmailError.value = '';
  const email = bindEmailAddress.value.trim().toLowerCase();
  if (!email) {
    bindEmailError.value = '请输入邮箱';
    return;
  }
  const owner = auth.currentUid;
  const isCurrentOwner = () => !isUnmounted && auth.isLoggedIn && auth.currentUid === owner;
  bindEmailSending.value = true;
  try {
    const res = await api.sendEmailCode(email, 'bind');
    if (!isCurrentOwner()) return;
    if (res.devCode) bindEmailCode.value = res.devCode;
    site.notify('验证码已发送', 'success');
  } catch (err) {
    if (isCurrentOwner()) {
      bindEmailError.value = err instanceof ApiError ? err.message : '发送失败';
    }
  } finally {
    if (isCurrentOwner()) bindEmailSending.value = false;
  }
}

async function handleBindEmail() {
  if (!auth.user || bindEmailSaving.value) return;
  bindEmailError.value = '';
  const email = bindEmailAddress.value.trim().toLowerCase();
  const code = bindEmailCode.value.trim();
  if (!email || !/^\d{6}$/.test(code)) {
    bindEmailError.value = '请填写邮箱与 6 位验证码';
    return;
  }
  const owner = auth.currentUid;
  const isCurrentOwner = () => !isUnmounted && auth.isLoggedIn && auth.currentUid === owner;
  bindEmailSaving.value = true;
  try {
    const res = await api.bindEmail({ email, code });
    if (!isCurrentOwner()) return;
    if (auth.user) {
      auth.applySessionUser({ ...auth.user, email: res.email, emailVerified: res.emailVerified });
    }
    bindEmailAddress.value = '';
    bindEmailCode.value = '';
    site.notify('邮箱已绑定', 'success');
  } catch (err) {
    if (isCurrentOwner()) {
      bindEmailError.value = err instanceof ApiError ? err.message : '绑定失败';
    }
  } finally {
    if (isCurrentOwner()) bindEmailSaving.value = false;
  }
}

async function toggleEmailNotifyReply() {
  if (!auth.user || emailNotifySaving.value) return;
  const owner = auth.currentUid;
  const isCurrentOwner = () => !isUnmounted && auth.isLoggedIn && auth.currentUid === owner;
  emailNotifySaving.value = true;
  try {
    await auth.updateProfile({ emailNotifyReply: !auth.user.emailNotifyReply });
    if (!isCurrentOwner()) return;
    site.notify('已更新邮件提醒设置', 'success');
  } catch (err) {
    if (isCurrentOwner()) {
      site.notify(err instanceof ApiError ? err.message : '更新失败', 'error');
    }
  } finally {
    if (isCurrentOwner()) emailNotifySaving.value = false;
  }
}

async function handleUnbindOauth(id: string) {
  if (!auth.user || unbindingIds.value.has(id)) return;
  const owner = auth.currentUid;
  const isCurrentOwner = () => !isUnmounted && auth.isLoggedIn && auth.currentUid === owner;
  const acc = oauthAccounts.value.find((a) => a.id === id);
  const identity = acc?.providerUsername || acc?.providerEmail;
  const targetLabel = acc ? (identity ? `${acc.provider}（${identity}）` : acc.provider) : '该第三方账号';
  const confirmed = await confirmAction({
    title: '解绑第三方账号',
    message: `解绑 ${targetLabel} 后将无法继续用该账号直接登录。`,
    confirmText: '解绑',
    danger: true,
  });
  if (!confirmed || !isCurrentOwner() || unbindingIds.value.has(id)) return;
  unbindingIds.value.add(id);
  try {
    await api.unbindOAuthAccount(id);
    if (!isCurrentOwner()) return;
    oauthAccounts.value = oauthAccounts.value.filter((a) => a.id !== id);
    site.notify('已解绑', 'success');
  } catch (err) {
    if (isCurrentOwner()) {
      site.notify(err instanceof ApiError ? err.message : '解绑失败', 'error');
    }
  } finally {
    unbindingIds.value.delete(id);
  }
}

const loggingOut = ref(false);
let resettingAuth = false;

async function handleLogout() {
  if (loggingOut.value) return;
  loggingOut.value = true;
  try {
    await auth.explicitLogout();
    if (isUnmounted) return;
    site.notify('已退出登录', 'info');
    await site.loadBootstrap();
    if (!isUnmounted) await router.push('/');
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof Error ? err.message : '退出登录失败', 'error');
  } finally {
    loggingOut.value = false;
  }
}

function onTabKeydown(e: KeyboardEvent) {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const tabs = visibleTabs;
  e.preventDefault();
  const idx = tabs.findIndex((t) => t.key === activeTab.value);
  const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  const nextTab = tabs[nextIdx];
  if (nextTab) {
    selectTab(nextTab.key);
    void nextTick(() => tabListRef.value?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus());
  }
}

function postCoverUrl(post: PostItem): string | null {
  for (const m of post.media ?? []) {
    if (!m?.url) continue;
    const isImage = m.mediaKind
      ? m.mediaKind === 'image'
      : !m.mimeType || m.mimeType.startsWith('image/');
    if (!isImage) continue;
    const safe = sanitizeUrl(m.url, true);
    if (safe) return safe;
  }
  return null;
}

watch(
  () => auth.isLoggedIn ? auth.currentUid : null,
  (loggedIn, previous) => {
    visitorPreview.value = false;
    avatarUploading.value = false;
    profileSubmitting.value = false;
    pwdSubmitting.value = false;
    bindEmailSending.value = false;
    bindEmailSaving.value = false;
    emailNotifySaving.value = false;
    unbindingIds.value.clear();
    ++oauthSeq;
    if (previous) {
      resettingAuth = true;
      activeTab.value = 'posts';
      postsFilter.value = 'all';
      searchText.value = '';
      sortMode.value = 'latest';
      currentPassword.value = '';
      newPassword.value = '';
      pwdError.value = '';
      profileError.value = '';
      bindEmailAddress.value = '';
      bindEmailCode.value = '';
      bindEmailError.value = '';
      oauthAccounts.value = [];
      userBio.value = null;
      postCount.value = likeCount.value = followerCount.value = followingCount.value = myTotalViews.value = 0;
      void nextTick(() => { resettingAuth = false; });
    } else if (!loggedIn) {
      oauthAccounts.value = [];
      bindEmailAddress.value = '';
      bindEmailCode.value = '';
      bindEmailError.value = '';
      profileError.value = '';
      postsFilter.value = 'all';
    }
    ++loadSeq;
    ++statsSeq;
    window.clearTimeout(searchTimer);
    items.value = [];
    if (loggedIn) {
      syncProfileInputs();
      void loadStats();
      void loadList(true);
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  isUnmounted = true;
  ++loadSeq;
  ++statsSeq;
  ++oauthSeq;
  window.clearTimeout(searchTimer);
});
</script>

<template>
  <div class="profile max-w-[var(--ds-workspace-width)] mx-auto flex flex-col md:gap-4">
    <!-- Guest State -->
    <div v-if="!auth.isLoggedIn || !auth.user" class="ds-card ds-mobile-flat p-10 text-center flex flex-col items-center gap-3">
      <AvatarBadge ghost size="xl" />
      <h1 class="text-base font-semibold">未登录</h1>
      <button type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">
        登录
      </button>
    </div>

    <!-- Authenticated Space -->
    <template v-else>
      <!-- Top Space Header Card (Banner + Sub-Navigation + Stats Strip) -->
      <section class="profile-summary ds-card ds-mobile-flat overflow-hidden">
        <!-- Hero Banner -->
        <div
          class="me-hero-banner relative min-h-[152px] md:min-h-[184px] px-4 sm:px-6 py-4 sm:py-5 flex flex-col justify-end overflow-hidden bg-[var(--ds-color-surface-sink)] border-b border-[var(--ds-color-border)]"
        >
          <img
            :src="DEFAULT_ME_BANNER_URL"
            alt=""
            aria-hidden="true"
            decoding="async"
            fetchpriority="high"
            class="absolute inset-0 w-full h-full object-cover object-[30%_46%] select-none pointer-events-none"
          />
          <div class="me-hero-scrim absolute inset-0 pointer-events-none" aria-hidden="true" />
          <div class="relative z-10 flex items-end justify-between gap-4 flex-wrap">
            <!-- Left: Avatar + Identity -->
            <div class="flex items-center gap-3.5 sm:gap-4 min-w-0">
              <button
                type="button"
                class="profile-avatar relative rounded-full p-0 border-0 bg-[var(--ds-color-surface)] cursor-pointer inline-flex shrink-0 ring-2 ring-white/85"
                aria-label="头像设置"
                @click="selectTab('settings')"
              >
                <AvatarBadge
                  :name="auth.user.name"
                  :avatar-url="auth.user.avatarUrl"
                  :role="auth.user.role"
                  :level="auth.user.level"
                  :name-color="auth.user.nameColor"
                  size="xl"
                />
              </button>

              <div class="min-w-0 text-white me-hero-text">
                <div class="flex items-center gap-2 flex-wrap">
                  <h1 class="text-xl sm:text-2xl font-semibold truncate text-white">
                    {{ auth.user.name }}
                  </h1>
                  <span
                    v-if="levelsEnabled"
                    class="me-hero-pill inline-flex items-center px-2 py-0.5 rounded-[var(--ds-radius-sm)] text-[0.75rem] font-semibold leading-none tracking-wide text-white border border-white/25"
                  >
                    Lv{{ auth.user.level ?? 1 }}
                  </span>
                  <VerifiedBadges :role="auth.user.role" :is-verified="auth.user.isVerified" size="md" />
                  <CustomTitleBadges v-if="levelsEnabled" :titles="auth.user.customTitles" />
                </div>

                <p class="mt-1 text-[0.8125rem] text-white/90 flex items-center gap-x-2.5 gap-y-0.5 flex-wrap">
                  <span class="truncate max-w-full">@{{ auth.user.username || '—' }}</span>
                  <span v-if="userBio" class="truncate max-w-full sm:max-w-[360px]">· {{ userBio }}</span>
                  <button
                    v-else
                    type="button"
                    class="ds-btn ds-btn--sm ds-btn--ghost me-hero-pill me-hero-action"
                    @click="selectTab('settings')"
                  >
                    编辑资料
                  </button>
                </p>
              </div>
            </div>

            <!-- Right: Perspective Control -->
            <div class="ml-auto max-md:order-first max-md:w-full flex justify-end">
              <div class="me-hero-pill inline-flex items-center flex-wrap p-0.5 gap-0.5 rounded-[var(--ds-radius-md)]">
                <RouterLink
                  v-if="site.bootstrapped && site.isPluginEnabled('invites')"
                  to="/invites"
                  class="ds-btn ds-btn--sm ds-btn--ghost me-hero-action no-underline"
                >
                  <IconSvg name="users" :size="16" /> 邀请同学
                </RouterLink>
                <button
                  type="button"
                  class="ds-btn ds-btn--sm ds-btn--ghost me-hero-action"
                  @click="visitorPreview = true"
                >
                  <IconSvg name="eye" :size="16" />
                  <span>访客视角</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        <dl class="profile-stats grid grid-cols-4 items-start gap-y-3 text-center px-3 py-4 md:px-6 md:py-5">
          <div v-for="stat in profileStats" :key="stat.label" class="flex flex-col-reverse items-center gap-0.5 wrap-anywhere">
            <dt class="text-[0.8125rem] text-[var(--ds-color-muted)]">{{ stat.label }}</dt>
            <dd class="font-semibold text-[1.0625rem] tabular-nums">{{ statsLoading ? '—' : stat.count }}</dd>
          </div>
        </dl>
      </section>

      <!-- Two-Column Body -->
      <div class="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_clamp(300px,27%,388px)] gap-5 items-start">
        <!-- Left Main Column -->
        <div class="profile-main min-w-0 flex flex-col">
          <div
            ref="tabListRef"
            role="tablist"
            aria-label="个人空间导航"
            class="profile-tabs ds-mobile-flat grid grid-cols-4 items-center px-1 md:flex md:gap-8 md:px-6"
            @keydown="onTabKeydown"
          >
            <button
              v-for="tab in visibleTabs"
              :key="tab.key"
              type="button"
              role="tab"
              :aria-selected="activeTab === tab.key"
              :tabindex="activeTab === tab.key ? 0 : -1"
              class="relative min-w-11 min-h-12 text-[0.9375rem] font-medium cursor-pointer transition-colors hover:text-[var(--ds-color-brand-text)]"
              @click="selectTab(tab.key)"
            >{{ tab.label }}</button>
          </div>

          <!-- Settings Tab -->
          <template v-if="activeTab === 'settings'">
            <section class="ds-card ds-mobile-flat p-4 sm:p-6 flex flex-col gap-5">
              <div class="flex items-center justify-between gap-3 flex-wrap">
                <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)]">基本资料</h2>
                <input
                  ref="avatarInputRef"
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  class="sr-only"
                  @change="handleAvatarFileChange"
                />
                <div class="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    class="ds-btn ds-btn--sm ds-btn--soft"
                    :disabled="avatarUploading"
                    @click="avatarInputRef?.click()"
                  >
                    {{ avatarUploading ? '上传中…' : (auth.user.avatarUrl ? '更换头像' : '上传头像') }}
                  </button>
                  <button
                    v-if="auth.user.avatarUrl"
                    type="button"
                    class="ds-btn ds-btn--sm ds-btn--ghost"
                    :disabled="avatarUploading"
                    @click="handleResetAvatar"
                  >
                    恢复默认
                  </button>
                </div>
              </div>

              <form class="grid grid-cols-1 sm:grid-cols-2 gap-3" @submit.prevent="handleSaveProfile">
                <div class="flex flex-col gap-1.5">
                  <label for="me-profile-nickname" class="ds-label">昵称</label>
                  <input
                    id="me-profile-nickname"
                    v-model="profileNickname"
                    type="text"
                    maxlength="24"
                    class="ds-input"
                    required
                  />
                </div>
                <div class="flex flex-col gap-1.5">
                  <label for="me-profile-username" class="ds-label">
                    {{ usernameCooldownDays > 0 ? `用户名（${usernameCooldownDays} 天后可改）` : '用户名' }}
                  </label>
                  <input
                    id="me-profile-username"
                    v-model="profileUsername"
                    type="text"
                    maxlength="32"
                    class="ds-input"
                    placeholder="小写字母或数字"
                    :disabled="usernameCooldownDays > 0"
                  />
                </div>
                <p
                  v-if="profileError"
                  class="sm:col-span-2 px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
                  style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
                >
                  {{ profileError }}
                </p>
                <div class="sm:col-span-2 flex justify-end pt-1">
                  <button type="submit" class="ds-btn" :disabled="profileSubmitting"
                    :class="profileSubmitting || profileNickname !== auth.user.name || profileUsername !== (auth.user.username ?? '') ? 'ds-btn--primary' : 'ds-btn--soft'">
                    {{ profileSubmitting ? '保存中…' : '保存资料' }}
                  </button>
                </div>
              </form>
            </section>

            <section class="ds-card ds-mobile-flat p-4 sm:p-6 flex flex-col gap-4">
              <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)]">账号与安全</h2>
              <form class="grid grid-cols-1 sm:grid-cols-2 gap-3" @submit.prevent="handleChangePassword">
                <div class="flex flex-col gap-1.5">
                  <label for="me-current-pwd" class="ds-label">当前密码</label>
                  <input
                    id="me-current-pwd"
                    v-model="currentPassword"
                    type="password"
                    autocomplete="current-password"
                    class="ds-input"
                    required
                  />
                </div>
                <div class="flex flex-col gap-1.5">
                  <label for="me-new-pwd" class="ds-label">新密码</label>
                  <input
                    id="me-new-pwd"
                    v-model="newPassword"
                    type="password"
                    autocomplete="new-password"
                    minlength="8"
                    maxlength="128"
                    class="ds-input"
                    placeholder="8–128 位"
                    required
                  />
                </div>
                <p
                  v-if="pwdError"
                  class="sm:col-span-2 px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
                  style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
                >
                  {{ pwdError }}
                </p>
                <div class="sm:col-span-2 flex justify-end pt-1">
                  <button type="submit" class="ds-btn" :disabled="pwdSubmitting"
                    :class="currentPassword || newPassword ? 'ds-btn--primary' : 'ds-btn--soft'">
                    {{ pwdSubmitting ? '修改中…' : '修改密码' }}
                  </button>
                </div>
              </form>

              <div class="pt-4 border-t border-[var(--ds-color-border)] flex items-center justify-between gap-3 flex-wrap">
                <div class="flex items-center gap-0.5 p-1 flex-wrap rounded-[var(--ds-radius-md)] bg-[var(--ds-color-surface-soft)]">
                  <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="prefs.cyclePerfMode()">
                    {{ perfLabel }}
                  </button>
                  <button
                    type="button"
                    class="ds-btn ds-btn--ghost ds-btn--sm"
                    :disabled="!sysNotifSupported"
                    @click="toggleSystemNotification"
                  >
                    {{ sysNotifLabel }}
                  </button>
                </div>
                <button type="button" class="ds-btn ds-btn--danger ds-btn--sm ml-auto" :disabled="loggingOut" @click="handleLogout">
                  <IconSvg name="logout" :size="16" /> {{ loggingOut ? '退出中…' : '退出登录' }}
                </button>
              </div>
            </section>

            <InviteView v-if="site.bootstrapped && site.isPluginEnabled('invites')" embedded />

            <section class="ds-card ds-mobile-flat p-4 sm:p-6 flex flex-col gap-4">
              <div class="flex items-center justify-between gap-2 flex-wrap">
                <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)]">邮箱与提醒</h2>
                <span v-if="auth.user.email" class="text-xs wrap-anywhere text-[var(--ds-color-text-3)]">
                  {{ auth.user.email }}{{ auth.user.emailVerified ? ' · 已验证' : '' }}
                </span>
              </div>
              <form class="flex flex-wrap gap-3" @submit.prevent="handleBindEmail">
                <input
                  v-model="bindEmailAddress"
                  type="email"
                  maxlength="255"
                  class="ds-input flex-[1_1_15rem] min-w-0"
                  placeholder="绑定邮箱"
                  aria-label="绑定邮箱"
                />
                <div class="flex flex-wrap flex-[1_1_19rem] items-center gap-2">
                  <input
                    v-model="bindEmailCode"
                    type="text"
                    maxlength="6"
                    class="ds-input min-w-0 flex-[1_1_7rem]"
                    placeholder="6 位验证码"
                    aria-label="邮箱验证码"
                  />
                  <button type="button" class="ds-btn shrink-0" :class="bindEmailAddress && !bindEmailCode ? 'ds-btn--primary' : 'ds-btn--ghost'"
                    :disabled="bindEmailSending" @click="handleSendBindEmailCode">
                    {{ bindEmailSending ? '发送中…' : '发验证码' }}
                  </button>
                  <button type="submit" class="ds-btn ml-auto shrink-0" :class="bindEmailCode ? 'ds-btn--primary' : 'ds-btn--soft'" :disabled="bindEmailSaving">
                    绑定
                  </button>
                </div>
                <p v-if="bindEmailError" class="w-full text-xs text-[var(--ds-color-danger)]">{{ bindEmailError }}</p>
              </form>
              <label class="inline-flex items-center gap-2 text-sm cursor-pointer">
                <input
                  type="checkbox"
                  :checked="Boolean(auth.user.emailNotifyReply)"
                  :disabled="!auth.user.email || emailNotifySaving"
                  class="size-4 accent-[var(--ds-color-brand)]"
                  @change="toggleEmailNotifyReply"
                />
                <span>离线收到回复时邮件提醒</span>
              </label>
            </section>

            <section v-if="oauthProviders.length || oauthAccounts.length" class="ds-card ds-mobile-flat p-4 sm:p-6 flex flex-col gap-3">
              <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)]">第三方账号</h2>
              <div v-if="oauthAccounts.length" class="flex flex-col gap-2">
                <div v-for="acc in oauthAccounts" :key="acc.id" class="flex items-center justify-between gap-3 text-sm">
                  <span class="wrap-anywhere">{{ acc.provider }} · {{ acc.providerUsername || acc.providerEmail || '已绑定' }}</span>
                  <button
                    type="button"
                    class="ds-btn ds-btn--sm ds-btn--danger shrink-0"
                    :disabled="unbindingIds.has(acc.id)"
                    @click="handleUnbindOauth(acc.id)"
                  >
                    {{ unbindingIds.has(acc.id) ? '解绑中…' : '解绑' }}
                  </button>
                </div>
              </div>
              <div class="flex flex-wrap gap-2">
                <a
                  v-for="p in oauthProviders"
                  :key="p.id"
                  :href="`/api/auth/oauth/${encodeURIComponent(p.id)}/start?mode=bind&redirect=%2Fme`"
                  class="ds-btn ds-btn--soft ds-btn--sm no-underline max-w-full"
                >
                  <span class="truncate">绑定 {{ p.label }}</span>
                </a>
              </div>
            </section>
          </template>

          <template v-else>
            <section class="ds-card ds-mobile-flat overflow-hidden">
              <div class="flex flex-wrap items-center gap-x-4 mx-4 md:mx-6 py-2 border-b border-[var(--ds-color-border)]">
                <label class="flex items-center gap-2 flex-[1_0_8rem] min-w-0 text-[var(--ds-color-muted)]">
                  <IconSvg name="search" :size="17" class="shrink-0" />
                  <input
                    v-model="searchText"
                    type="search"
                    maxlength="100"
                    placeholder="搜索当前列表"
                    aria-label="搜索当前列表"
                    class="w-full min-w-0 h-11 md:h-9 md:text-sm text-[var(--ds-color-text)] placeholder:text-[var(--ds-color-muted)]"
                  />
                </label>
                <div class="flex flex-wrap items-center gap-x-4">
                  <select v-if="activeTab === 'posts'" v-model="postsFilter" aria-label="状态筛选" class="text-sm text-[var(--ds-color-text-2)] bg-[var(--ds-color-surface)] h-11 md:h-9 cursor-pointer">
                    <option value="all">全部帖子</option>
                    <option value="drafts">草稿与定时</option>
                  </select>
                  <select v-model="sortMode" aria-label="排序方式" class="text-sm text-[var(--ds-color-text-2)] bg-[var(--ds-color-surface)] h-11 md:h-9 cursor-pointer">
                    <option value="latest">最新发布</option>
                    <option value="likes">最多点赞</option>
                    <option value="views">最多浏览</option>
                  </select>
                </div>
              </div>

              <!-- Error / Loading / Empty / Grid -->
              <div v-if="errorMsg" class="p-8 text-center flex flex-col items-center gap-3">
                <p class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ errorMsg }}</p>
                <button type="button" class="ds-btn ds-btn--sm" @click="loadList(true)">
                  <IconSvg name="refresh" :size="14" /> 重试
                </button>
              </div>

              <div v-else-if="loading" class="px-4 md:px-6 divide-y divide-[var(--ds-color-border)]">
                <div
                  v-for="i in 4"
                  :key="i"
                  class="py-4 animate-pulse flex flex-col gap-2.5"
                >
                  <div class="h-4 w-3/5 rounded" style="background: var(--ds-color-surface-sink)" />
                  <div class="h-3 w-full rounded" style="background: var(--ds-color-surface-soft)" />
                  <div class="h-3 w-1/3 rounded" style="background: var(--ds-color-surface-soft)" />
                </div>
              </div>

              <div v-else-if="!visibleItems.length" class="p-10 text-center flex flex-col items-center gap-3">
                <p class="text-[0.9375rem] text-[var(--ds-color-text-3)]">
                  {{ emptyListMessage }}
                </p>
                <button v-if="searchText.trim()" type="button" class="ds-btn ds-btn--soft ds-btn--sm" @click="searchText = ''">
                  清除搜索
                </button>
                <RouterLink v-else-if="activeTab === 'saved'" to="/articles" class="ds-btn ds-btn--primary ds-btn--sm no-underline">
                  浏览帖子
                </RouterLink>
                <RouterLink
                  v-else-if="activeTab === 'posts' && (site.config.siteMode !== 'blog' || auth.user?.role === 'super_admin')"
                  to="/compose"
                  class="ds-btn ds-btn--primary ds-btn--sm no-underline"
                >
                  {{ site.config.siteMode === 'blog' ? '写文章' : '发帖' }}
                </RouterLink>
              </div>

              <div v-else ref="listEl" class="px-4 md:px-6 divide-y divide-[var(--ds-color-border)]">
                <article
                  v-for="post in visibleItems"
                  :key="post.id"
                  :data-article="post.id"
                  :data-article-slug="post.slug || undefined"
                  v-memo="[post.slug, post.title, post.content, post.blockName, post.status, post.isPinned, post.likeCount, post.commentCount, post.viewCount, post.publishedAt, post.createdAt, postCoverUrl(post)]"
                  class="ds-cv-row group relative py-4 flex items-start gap-3 focus-within:outline-2 focus-within:outline-[var(--ds-color-focus)]"
                >
                  <img
                    v-if="postCoverUrl(post)"
                    :src="postCoverUrl(post)!"
                    alt=""
                    class="order-last w-20 h-14 sm:w-28 sm:h-20 object-cover rounded-[var(--ds-radius-sm)] shrink-0"
                    loading="lazy"
                    decoding="async"
                    referrerpolicy="no-referrer"
                  />
                  <div class="min-w-0 flex-1 flex flex-col gap-1.5">
                    <div v-if="post.isPinned || post.blockName || post.status === 'pending' || post.status === 'draft' || post.status === 'scheduled'" class="flex items-center gap-2 text-[0.8125rem] text-[var(--ds-color-text-3)]">
                      <span v-if="post.isPinned" class="text-[var(--ds-color-accent-text)]">置顶</span>
                      <span v-if="post.blockName" class="truncate">{{ post.blockName }}</span>
                      <span v-if="post.status === 'pending'" class="ds-badge ds-badge--accent shrink-0">
                        审核中
                      </span>
                      <span v-else-if="post.status === 'draft'" class="ds-badge shrink-0">草稿</span>
                      <span v-else-if="post.status === 'scheduled'" class="ds-badge ds-badge--accent shrink-0">定时发布</span>
                    </div>
                    <h3 class="text-[1.0625rem] font-semibold line-clamp-2 break-words group-hover:text-[var(--ds-color-brand-text)] transition-colors">
                      <RouterLink
                        :to="post.status === 'draft' || post.status === 'scheduled' ? `/compose?edit=${post.id}` : `/post/${post.slug || post.id}`"
                        class="text-inherit no-underline after:absolute after:inset-0 focus:outline-none"
                      >
                        {{ post.title || '无标题' }}
                      </RouterLink>
                    </h3>
                    <p class="text-[0.9375rem] text-[var(--ds-color-text-2)] line-clamp-2 leading-relaxed [overflow-wrap:anywhere]">
                      {{ extractPlainExcerpt(post.content, 90) }}
                    </p>
                    <div
                      class="mt-1 flex flex-wrap gap-2 items-center justify-between text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums"
                    >
                      <span>{{ formatRelativeTime(post.status === 'published' ? post.publishedAt ?? post.createdAt : post.createdAt) }}</span>
                      <span class="inline-flex items-center gap-3">
                        <span class="inline-flex items-center gap-1"><IconSvg name="heart" :size="12" /> {{ post.likeCount ?? 0 }}</span>
                        <span class="inline-flex items-center gap-1"><IconSvg name="comment" :size="12" /> {{ post.commentCount ?? 0 }}</span>
                        <span class="inline-flex items-center gap-1"><IconSvg name="eye" :size="12" /> {{ post.viewCount ?? 0 }}</span>
                      </span>
                    </div>
                  </div>
                </article>
              </div>

              <div v-if="!loading && !errorMsg && hasMore" ref="loadSentinel" class="py-3 text-center">
                <p v-if="moreError" class="text-sm text-[var(--ds-color-danger)] mb-2" role="alert">{{ moreError }}</p>
                <button type="button" class="ds-btn ds-btn--ghost" :disabled="loadingMore" @click="loadList(false)">
                  {{ loadingMore ? '加载中…' : moreError ? '重试' : '加载更多' }}
                </button>
              </div>
            </section>
          </template>
        </div>

        <!-- Right Sidebar -->
        <aside class="profile-aside min-w-0 flex flex-col">
          <!-- Level & Check-in Card -->
          <section v-if="levelsEnabled || checkinEnabled" class="ds-card ds-mobile-flat p-4 sm:p-5 flex flex-col gap-3">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)]">
                {{ !levelsEnabled ? '打卡' : checkinEnabled ? '等级与打卡' : '等级' }}
              </h2>
              <span
                v-if="checkinEnabled"
                class="text-[0.75rem] font-medium text-[var(--ds-color-brand-text)] tabular-nums"
              >
                连续 {{ auth.user.checkinStreak ?? 0 }} 天
              </span>
            </div>

            <div v-if="levelInfo" class="flex flex-col gap-1.5">
              <div class="flex items-center justify-between text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
                <span>{{ levelInfo.levelTitle }} · {{ levelInfo.exp }} EXP</span>
                <span v-if="!levelInfo.isMax">还差 {{ Math.max(0, levelInfo.nextLevelExp - levelInfo.exp) }}</span>
                <span v-else>MAX</span>
              </div>
              <div class="h-2 rounded-full overflow-hidden" style="background: var(--ds-color-surface-sink)">
                <div
                  class="h-full rounded-full transition-[width] duration-300 ease-out"
                  style="background: var(--ds-color-brand)"
                  :style="{ width: `${levelInfo.progressPct}%` }"
                />
              </div>
            </div>
          </section>

          <!-- Space Summary Card -->
          <section class="ds-card ds-mobile-flat p-4 sm:p-5 flex flex-col gap-2.5">
            <h2 class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)]">空间概览</h2>
            <div class="flex items-center justify-between text-[0.8125rem]">
              <span class="text-[var(--ds-color-text-3)]">累计阅读</span>
              <span class="text-[var(--ds-color-text)] font-medium tabular-nums">{{ myTotalViews }}</span>
            </div>
            <div v-if="checkinEnabled" class="flex items-center justify-between text-[0.8125rem]">
              <span class="text-[var(--ds-color-text-3)]">累计打卡</span>
              <span class="text-[var(--ds-color-text)] font-medium tabular-nums">{{ auth.user.totalCheckins ?? 0 }} 天</span>
            </div>
            <div class="flex items-center justify-between text-[0.8125rem]">
              <span class="text-[var(--ds-color-text-3)]">身份</span>
              <span class="text-[var(--ds-color-text)] font-medium inline-flex items-center gap-1.5">
                <VerifiedBadges :role="auth.user.role" :is-verified="auth.user.isVerified" size="xs" />
                {{ auth.user.role === 'super_admin' ? '站长' : auth.user.role === 'admin' ? '管理员' : auth.user.isVerified ? '认证用户' : '普通用户' }}
              </span>
            </div>
          </section>
        </aside>
      </div>
      <UserProfileModal v-if="visitorPreview" open preview :user-id="auth.currentUid" @close="visitorPreview = false" />
    </template>
  </div>
</template>

<style scoped>
.profile-summary { container-type: inline-size; }
@container (max-width: 14rem) {
  .profile-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
.profile-tabs, .profile-main, .profile-aside { background: var(--ds-color-surface); }
.profile-tabs {
  border-block: 1px solid var(--ds-color-border);
  color: var(--ds-color-text-2);
}
.profile-tabs [aria-selected="true"] {
  color: var(--ds-color-brand-text);
  font-weight: 600;
}
.profile-tabs [aria-selected="true"]::after {
  content: '';
  position: absolute;
  inset: auto 50% 0;
  width: 2em;
  transform: translateX(-50%);
  height: 3px;
  background: var(--ds-color-indicator);
  border-radius: 2px 2px 0 0;
}
.profile-avatar :deep(.av) { --av-size: 56px; }
.profile-main > .ds-card, .profile-aside > .ds-card { border: none; border-radius: 0; }
.profile-main > .ds-card + .ds-card, .profile-aside > .ds-card + .ds-card {
  border-top: 1px solid var(--ds-color-border);
}
@media (min-width: 768px) {
  .profile-main, .profile-aside {
    border-radius: var(--ds-radius-md);
    border: 1px solid var(--ds-color-border);
    overflow: hidden;
  }
  .profile-tabs { border-top: none; }
}
@media (max-width: 767px) {
  .profile-aside { border-top: 1px solid var(--ds-color-border); }
}

.me-hero-scrim {
  background: var(--ds-profile-scrim);
}
.me-hero-text {
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.38);
}
.me-hero-pill {
  background: rgba(15, 23, 42, 0.5);
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
}
.me-hero-action, .me-hero-action:hover:not(:disabled) {
  color: white;
}
.me-hero-action:hover:not(:disabled), .me-hero-action:active:not(:disabled) {
  background: rgba(15, 23, 42, 0.72);
}
</style>
