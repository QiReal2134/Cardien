<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { api, ApiError, uploadFileToPresignedUrl, type PostItem } from '@web/api/client';
import { compressImageForUpload } from '@web/utils/image-compress';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import { computeLevelInfo, resolveUserTitles } from '@shared/levels';
import { extractPlainExcerpt } from '@web/utils/text';
import { formatRelativeTime } from '@web/utils/format';
import {
  getNotificationPermission,
  isSystemNotificationSupported,
  requestNotificationPermission,
} from '@web/utils/system-notification';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import CustomTitleBadges from '@web/components/CustomTitleBadges.vue';
import VerifiedBadges from '@web/components/VerifiedBadges.vue';
import IconSvg from '@web/components/IconSvg.vue';

const InviteCodesPanel = defineAsyncComponent(() => import('@web/components/InviteCodesPanel.vue'));

type SpaceTab = 'home' | 'posts' | 'saved' | 'liked' | 'settings';
type SortMode = 'latest' | 'likes' | 'views';

const DEFAULT_ME_BANNER_URL = '/me-bg-default.jpg';

const router = useRouter();
const auth = useAuthStore();
const prefs = usePrefsStore();
const site = useSiteStore();

const activeTab = ref<SpaceTab>('home');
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
const tabIndicator = ref({ left: 0, width: 0, ready: false, animated: false });
let loadSeq = 0;
let statsSeq = 0;
const loadSentinel = ref<HTMLElement | null>(null);
let observer: IntersectionObserver | null = null;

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

const visibleTabs = computed(() => {
  const base: Array<{ key: SpaceTab; label: string; icon: 'home' | 'article' | 'bookmark' | 'heart' | 'settings'; count?: number }> = [
    { key: 'home', label: '主页', icon: 'home' },
    { key: 'posts', label: '文章', icon: 'article', count: postCount.value },
    { key: 'saved', label: '收藏', icon: 'bookmark' },
    { key: 'liked', label: '点赞', icon: 'heart' },
  ];
  if (!visitorPreview.value) {
    base.push({ key: 'settings', label: '设置', icon: 'settings' });
  }
  return base;
});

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

const userTitles = computed(() =>
  auth.user
    ? resolveUserTitles({
        level: auth.user.level,
        role: auth.user.role,
        specialTitle: auth.user.specialTitle ?? null,
      })
    : null
);

const levelInfo = computed(() =>
  auth.user ? computeLevelInfo(auth.user.exp ?? 0, auth.user.level ?? 1) : null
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

const pinnedPost = computed(() =>
  activeTab.value === 'home' ? items.value.find((p) => p.isPinned) ?? null : null
);

const filteredSortedItems = computed(() => {
  const q = searchText.value.trim().toLowerCase();
  let list = items.value;
  if (q) {
    list = list.filter((p) => {
      const title = (p.title ?? '').toLowerCase();
      const content = (p.content ?? '').toLowerCase();
      const block = (p.blockName ?? '').toLowerCase();
      return title.includes(q) || content.includes(q) || block.includes(q);
    });
  }
  const sorted = [...list];
  if (sortMode.value === 'likes') {
    sorted.sort((a, b) => (b.likeCount ?? 0) - (a.likeCount ?? 0));
  } else if (sortMode.value === 'views') {
    sorted.sort((a, b) => (b.viewCount ?? 0) - (a.viewCount ?? 0));
  } else {
    const tsById = new Map<string, number>();
    for (const p of sorted) {
      tsById.set(p.id, Date.parse(p.createdAt) || 0);
    }
    sorted.sort((a, b) => (tsById.get(b.id) ?? 0) - (tsById.get(a.id) ?? 0));
  }
  if (activeTab.value === 'home') {
    return sorted.slice(0, 6);
  }
  return sorted;
});

function updateIndicator() {
  const container = tabListRef.value;
  if (!container) return;
  const activeEl = container.querySelector<HTMLElement>('[aria-selected="true"]');
  if (!activeEl) {
    tabIndicator.value = { left: 0, width: 0, ready: false, animated: false };
    return;
  }
  const wasReady = tabIndicator.value.ready;
  tabIndicator.value = {
    left: activeEl.offsetLeft,
    width: activeEl.offsetWidth,
    ready: true,
    animated: wasReady,
  };
}

function selectTab(tab: SpaceTab) {
  if (tab === activeTab.value) return;
  activeTab.value = tab;
  if (tab === 'settings') {
    syncProfileInputs();
  } else {
    void loadList(true);
  }
}

function toggleVisitorPreview() {
  visitorPreview.value = !visitorPreview.value;
  if (visitorPreview.value && activeTab.value === 'settings') {
    activeTab.value = 'home';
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
    const recent = res.recentPosts || res.posts;
    if (recent && myTotalViews.value === 0) {
      myTotalViews.value = recent.reduce((acc, p) => acc + Number(p.viewCount ?? 0), 0);
    }
  } catch {
    // Silent fallback to local counts
  } finally {
    if (seq === statsSeq) statsLoading.value = false;
  }
}

async function loadList(reset = true) {
  if (!auth.isLoggedIn || activeTab.value === 'settings') return;
  if (!reset && (loading.value || loadingMore.value || !hasMore.value)) return;

  const seq = ++loadSeq;
  if (reset) {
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
          : { mine: 1, limit: 30, offset };
    const res = await api.listPosts(query);
    if (seq !== loadSeq) return;
    const fetched = res.items || res.posts || [];
    const nextItems = reset ? fetched : appendUniquePosts(items.value, fetched);
    const added = reset ? nextItems.length : nextItems.length - items.value.length;
    items.value = nextItems;
    if (activeTab.value === 'home' || activeTab.value === 'posts') {
      myTotalViews.value = nextItems.reduce((acc, p) => acc + Number(p.viewCount ?? 0), 0);
    }
    nextOffset.value = res.nextOffset ?? null;
    hasMore.value = Boolean(res.hasMore && res.nextOffset !== null && fetched.length > 0 && added > 0);
  } catch (err) {
    if (seq !== loadSeq) return;
    errorMsg.value = err instanceof ApiError ? err.message : '加载失败';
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

  profileSubmitting.value = true;
  try {
    await auth.updateProfile(payload);
    site.notify('资料已更新', 'success');
  } catch (err) {
    profileError.value = err instanceof ApiError ? err.message : '保存失败';
  } finally {
    profileSubmitting.value = false;
  }
}

async function handleAvatarFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || !auth.user || avatarUploading.value) return;

  profileError.value = '';
  avatarUploading.value = true;
  try {
    const compressed = await compressImageForUpload(file, {
      targetMaxBytes: 120 * 1024,
      maxDimension: 512,
      createPreviewUrl: false,
    });
    const presign = await api.presignUpload({
      sha256: compressed.sha256,
      sizeBytes: compressed.sizeBytes,
      mimeType: compressed.mimeType,
      visibility: 'public',
      filename: `${compressed.sha256.slice(0, 12)}.${compressed.extension}`,
    });

    if (!presign.deduplicated) {
      if (!presign.uploadUrl) throw new Error('服务端未返回上传地址');
      await uploadFileToPresignedUrl(
        presign.uploadUrl,
        compressed.blob,
        compressed.mimeType,
        undefined,
        presign.requiredHeaders
      );
      const done = await api.completeUpload({ mediaId: presign.mediaId });
      if (done.status === 'blocked') {
        profileError.value = done.message || '图片未通过安全审核';
        return;
      }
      if (done.status !== 'approved') {
        site.notify(done.message || '图片已提交审核，通过后请重新上传', 'warning');
        return;
      }
    } else if (presign.status !== 'approved') {
      site.notify('图片尚未通过审核，请稍后重试', 'warning');
      return;
    }

    await auth.updateProfile({ avatarMediaId: presign.mediaId });
    site.notify('头像已更新', 'success');
  } catch (err) {
    profileError.value = err instanceof Error ? err.message : '头像上传失败';
  } finally {
    avatarUploading.value = false;
  }
}

async function handleResetAvatar() {
  if (!auth.user || !auth.user.avatarUrl || avatarUploading.value) return;
  profileError.value = '';
  avatarUploading.value = true;
  try {
    await auth.updateProfile({ avatarMediaId: null });
    site.notify('已恢复默认头像', 'success');
  } catch (err) {
    profileError.value = err instanceof ApiError ? err.message : '操作失败';
  } finally {
    avatarUploading.value = false;
  }
}

async function handleChangePassword() {
  if (!auth.user || pwdSubmitting.value) return;
  pwdError.value = '';
  if (!currentPassword.value || !newPassword.value) {
    pwdError.value = '请填写完整密码';
    return;
  }
  pwdSubmitting.value = true;
  try {
    await api.changePassword({
      currentPassword: currentPassword.value,
      newPassword: newPassword.value,
    });
    currentPassword.value = '';
    newPassword.value = '';
    site.notify('密码已修改', 'success');
  } catch (err) {
    pwdError.value = err instanceof ApiError ? err.message : '修改失败';
  } finally {
    pwdSubmitting.value = false;
  }
}

async function handleLogout() {
  await auth.explicitLogout();
  site.notify('已退出登录', 'info');
  await site.loadBootstrap();
  router.push('/');
}

function onTabKeydown(e: KeyboardEvent) {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const tabs = visibleTabs.value;
  if (!tabs.length) return;
  e.preventDefault();
  const idx = tabs.findIndex((t) => t.key === activeTab.value);
  const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  const nextTab = tabs[nextIdx];
  if (nextTab) selectTab(nextTab.key);
}

function postCoverUrl(post: PostItem): string | null {
  const first = post.media?.find((m) => Boolean(m?.url));
  return first?.url ?? null;
}

watch(
  () => auth.isLoggedIn,
  (loggedIn) => {
    if (loggedIn) {
      syncProfileInputs();
      void loadStats();
      void loadList(true);
    } else {
      items.value = [];
    }
  },
  { immediate: true }
);

watch(
  () => [activeTab.value, visitorPreview.value, auth.isLoggedIn],
  () => {
    void nextTick(() => updateIndicator());
  },
  { immediate: true }
);

onMounted(() => {
  void nextTick(() => updateIndicator());
  window.addEventListener('resize', updateIndicator, { passive: true });
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && hasMore.value && !loading.value && !loadingMore.value) {
          void loadList(false);
        }
      },
      { rootMargin: '240px' }
    );
    if (loadSentinel.value) observer.observe(loadSentinel.value);
  }
});

watch(loadSentinel, (el) => {
  observer?.disconnect();
  if (el) observer?.observe(el);
});

onUnmounted(() => {
  window.removeEventListener('resize', updateIndicator);
  observer?.disconnect();
});
</script>

<template>
  <div class="max-w-[1160px] mx-auto flex flex-col gap-4">
    <!-- Guest State -->
    <div v-if="!auth.isLoggedIn || !auth.user" class="ds-card p-10 text-center flex flex-col items-center gap-3">
      <AvatarBadge ghost size="xl" />
      <h2 class="text-[1rem] font-semibold">未登录</h2>
      <button type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">
        登录
      </button>
    </div>

    <!-- Authenticated Space -->
    <template v-else>
      <!-- Top Space Header Card (Banner + Sub-Navigation + Stats Strip) -->
      <section class="ds-card overflow-hidden">
        <!-- Hero Banner -->
        <div
          class="me-hero-banner relative min-h-[172px] sm:min-h-[212px] px-4 sm:px-6 py-4 sm:py-5 flex flex-col justify-end overflow-hidden bg-[var(--ds-color-surface-sink)] border-b border-[var(--ds-color-border)]"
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
                class="relative rounded-full p-0 border-0 bg-transparent cursor-pointer group shrink-0 ring-2 ring-white/85 shadow-sm"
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
                  <h1 class="text-[1.1875rem] sm:text-[1.375rem] font-semibold tracking-[-0.02em] truncate text-white">
                    {{ auth.user.name }}
                  </h1>
                  <span
                    class="me-hero-pill inline-flex items-center px-2 py-0.5 rounded-[var(--ds-radius-sm)] text-[0.75rem] font-semibold leading-none tracking-wide text-white border border-white/25"
                  >
                    Lv{{ auth.user.level ?? 1 }}
                  </span>
                  <VerifiedBadges :role="auth.user.role" :is-verified="auth.user.isVerified" size="md" />
                  <CustomTitleBadges :titles="auth.user.customTitles" />
                </div>

                <p class="mt-1 text-[0.8125rem] text-white/90 flex items-center gap-x-2.5 gap-y-0.5 flex-wrap">
                  <span>@{{ auth.user.username || '—' }}</span>
                  <span v-if="userBio" class="truncate max-w-[360px]">· {{ userBio }}</span>
                  <button
                    v-else-if="!visitorPreview"
                    type="button"
                    class="me-hero-pill border border-white/30 py-1 px-2.5 rounded-full text-[0.8125rem] text-white cursor-pointer transition-colors"
                    @click="selectTab('settings')"
                  >
                    编辑资料
                  </button>
                </p>
              </div>
            </div>

            <!-- Right: Perspective Control -->
            <div class="flex items-center gap-2 ml-auto">
              <button
                type="button"
                class="me-hero-pill h-9 sm:h-8 px-3 rounded-[var(--ds-radius-md)] text-[0.8125rem] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors border border-white/30 text-white"
                @click="toggleVisitorPreview"
              >
                <IconSvg :name="visitorPreview ? 'eye' : 'user'" :size="14" />
                <span>视角：{{ visitorPreview ? '访客' : '我自己' }}</span>
              </button>
            </div>
          </div>
        </div>

        <!-- Sub-Navigation + Search + Stats Strip -->
        <div class="px-4 sm:px-6 flex items-center justify-between gap-4 flex-wrap bg-[var(--ds-color-surface)]">
          <!-- Left: Tabs + Inline Search -->
          <div class="flex items-center gap-4 sm:gap-6 min-w-0 flex-wrap">
            <div
              ref="tabListRef"
              role="tablist"
              aria-label="个人空间导航"
              class="relative flex items-center gap-4 sm:gap-6 overflow-x-auto no-scrollbar"
              @keydown="onTabKeydown"
            >
              <button
                v-for="tab in visibleTabs"
                :key="tab.key"
                type="button"
                role="tab"
                :aria-selected="activeTab === tab.key"
                class="relative py-3.5 px-0.5 inline-flex items-center gap-1.5 text-[0.875rem] border-0 bg-transparent cursor-pointer whitespace-nowrap transition-colors duration-200"
                :class="activeTab === tab.key ? 'font-semibold text-[var(--ds-color-brand-text)]' : 'font-normal text-[var(--ds-color-text-2)] hover:text-[var(--ds-color-text)]'"
                @click="selectTab(tab.key)"
              >
                <IconSvg :name="tab.icon" :size="15" />
                <span>{{ tab.label }}</span>
                <span
                  v-if="typeof tab.count === 'number'"
                  class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums"
                >
                  {{ tab.count }}
                </span>
              </button>
              <span
                aria-hidden="true"
                class="pointer-events-none absolute left-0 bottom-0 h-[2.5px] rounded-full will-change-transform"
                :style="{
                  background: 'var(--ds-color-brand)',
                  width: `${tabIndicator.width}px`,
                  transform: `translate3d(${tabIndicator.left}px, 0, 0)`,
                  opacity: tabIndicator.ready ? 1 : 0,
                  transition: tabIndicator.animated
                    ? 'transform 260ms var(--ds-ease), width 260ms var(--ds-ease), opacity 150ms var(--ds-ease)'
                    : 'none',
                }"
              />
            </div>

            <div
              v-if="activeTab !== 'settings'"
              class="flex items-center h-9 sm:h-8 px-3 rounded-full border border-[var(--ds-color-border)] bg-[var(--ds-color-surface-soft)] focus-within:border-[var(--ds-color-brand)] transition-colors w-full sm:w-auto"
            >
              <input
                v-model="searchText"
                type="search"
                placeholder="搜索文章"
                aria-label="搜索文章"
                class="w-full sm:w-36 bg-transparent border-0 outline-none text-[0.8125rem] text-[var(--ds-color-text)] placeholder:text-[var(--ds-color-text-3)]"
              />
              <IconSvg name="search" :size="14" class="text-[var(--ds-color-text-3)] shrink-0" />
            </div>
          </div>

          <!-- Right: 4-Column Numeric Stats -->
          <div class="flex items-center justify-around sm:justify-end gap-4 sm:gap-5 py-2.5 w-full sm:w-auto border-t sm:border-t-0 border-[var(--ds-color-border)] ml-auto">
            <div class="text-center min-w-[44px]">
              <div class="text-[0.75rem] text-[var(--ds-color-text-3)] leading-tight">关注</div>
              <div class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)] tabular-nums mt-0.5">
                {{ statsLoading ? '—' : followingCount }}
              </div>
            </div>
            <div class="text-center min-w-[44px]">
              <div class="text-[0.75rem] text-[var(--ds-color-text-3)] leading-tight">粉丝</div>
              <div class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)] tabular-nums mt-0.5">
                {{ statsLoading ? '—' : followerCount }}
              </div>
            </div>
            <div class="text-center min-w-[44px]">
              <div class="text-[0.75rem] text-[var(--ds-color-text-3)] leading-tight">获赞</div>
              <div class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)] tabular-nums mt-0.5">
                {{ statsLoading ? '—' : likeCount }}
              </div>
            </div>
            <div class="text-center min-w-[44px]">
              <div class="text-[0.75rem] text-[var(--ds-color-text-3)] leading-tight">文章</div>
              <div class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)] tabular-nums mt-0.5">
                {{ statsLoading ? '—' : postCount }}
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- Two-Column Body -->
      <div class="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_300px] gap-4 items-start">
        <!-- Left Main Column -->
        <div class="min-w-0 flex flex-col gap-4">
          <!-- Settings Tab -->
          <template v-if="activeTab === 'settings' && !visitorPreview">
            <section class="ds-card p-4 sm:p-6 flex flex-col gap-5">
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
                    class="ds-btn ds-btn--sm"
                    :disabled="avatarUploading"
                    @click="avatarInputRef?.click()"
                  >
                    {{ avatarUploading ? '上传中…' : (auth.user.avatarUrl ? '更换头像' : '上传头像') }}
                  </button>
                  <button
                    v-if="auth.user.avatarUrl"
                    type="button"
                    class="ds-btn ds-btn--sm"
                    :disabled="avatarUploading"
                    @click="handleResetAvatar"
                  >
                    恢复默认
                  </button>
                </div>
              </div>

              <form class="grid grid-cols-1 sm:grid-cols-2 gap-3" @submit.prevent="handleSaveProfile">
                <div class="flex flex-col gap-1.5">
                  <label for="me-profile-nickname" class="text-[0.8125rem] font-medium text-[var(--ds-color-text-2)]">昵称</label>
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
                  <label for="me-profile-username" class="text-[0.8125rem] font-medium text-[var(--ds-color-text-2)]">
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
                <div class="sm:col-span-2 flex justify-end pt-2 border-t border-[var(--ds-color-border)]">
                  <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="profileSubmitting">
                    {{ profileSubmitting ? '保存中…' : '保存资料' }}
                  </button>
                </div>
              </form>
            </section>

            <section class="ds-card p-4 sm:p-6 flex flex-col gap-4">
              <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)]">账号与安全</h2>
              <form class="grid grid-cols-1 sm:grid-cols-2 gap-3" @submit.prevent="handleChangePassword">
                <div class="flex flex-col gap-1.5">
                  <label for="me-current-pwd" class="text-[0.8125rem] font-medium text-[var(--ds-color-text-2)]">当前密码</label>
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
                  <label for="me-new-pwd" class="text-[0.8125rem] font-medium text-[var(--ds-color-text-2)]">新密码</label>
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
                <div class="sm:col-span-2 flex justify-end pt-2 border-t border-[var(--ds-color-border)]">
                  <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="pwdSubmitting">
                    {{ pwdSubmitting ? '修改中…' : '修改密码' }}
                  </button>
                </div>
              </form>

              <div class="pt-4 border-t border-[var(--ds-color-border)] flex items-center justify-between gap-3 flex-wrap">
                <div class="flex items-center gap-2 flex-wrap">
                  <button type="button" class="ds-btn ds-btn--sm" @click="prefs.cyclePerfMode()">
                    {{ perfLabel }}
                  </button>
                  <button
                    type="button"
                    class="ds-btn ds-btn--sm"
                    :disabled="!sysNotifSupported"
                    @click="toggleSystemNotification"
                  >
                    {{ sysNotifLabel }}
                  </button>
                </div>
                <button type="button" class="ds-btn ds-btn--danger ds-btn--sm" @click="handleLogout">
                  <IconSvg name="logout" :size="14" /> 退出登录
                </button>
              </div>
            </section>

            <InviteCodesPanel />
          </template>

          <!-- Content Tabs (主页 / 文章 / 收藏 / 点赞) -->
          <template v-else>
            <!-- Pinned Highlight on Home Tab -->
            <article
              v-if="pinnedPost && !loading"
              class="group relative ds-card p-4 sm:p-5 transition-colors hover:bg-[var(--td-bg-color-container-hover)] focus-within:ring-2 focus-within:ring-[var(--ds-color-focus)]"
            >
              <div class="flex items-center gap-2 mb-2">
                <span class="ds-badge ds-badge--brand">
                  <IconSvg name="pin" :size="12" /> 置顶
                </span>
                <span v-if="pinnedPost.blockName" class="text-[0.75rem] text-[var(--ds-color-text-3)]">
                  {{ pinnedPost.blockName }}
                </span>
              </div>
              <div class="flex items-start justify-between gap-4">
                <div class="min-w-0 flex-1">
                  <h3 class="text-[1rem] font-semibold text-[var(--ds-color-text)] truncate">
                    <RouterLink
                      :to="`/post/${pinnedPost.id}`"
                      class="text-inherit no-underline after:absolute after:inset-0 focus:outline-none group-hover:text-[var(--ds-color-brand-text)]"
                    >
                      {{ pinnedPost.title || '无标题' }}
                    </RouterLink>
                  </h3>
                  <p class="mt-1 text-[0.875rem] text-[var(--ds-color-text-2)] line-clamp-2">
                    {{ extractPlainExcerpt(pinnedPost.content, 120) }}
                  </p>
                  <div class="mt-2.5 flex items-center gap-4 text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
                    <span>{{ formatRelativeTime(pinnedPost.createdAt) }}</span>
                    <span class="inline-flex items-center gap-1">
                      <IconSvg name="heart" :size="13" /> {{ pinnedPost.likeCount ?? 0 }}
                    </span>
                    <span class="inline-flex items-center gap-1">
                      <IconSvg name="comment" :size="13" /> {{ pinnedPost.commentCount ?? 0 }}
                    </span>
                    <span class="inline-flex items-center gap-1">
                      <IconSvg name="eye" :size="13" /> {{ pinnedPost.viewCount ?? 0 }}
                    </span>
                  </div>
                </div>
                <img
                  v-if="postCoverUrl(pinnedPost)"
                  :src="postCoverUrl(pinnedPost)!"
                  alt=""
                  class="w-28 h-20 object-cover rounded-[var(--ds-radius-md)] shrink-0 border border-[var(--ds-color-border)]"
                  loading="lazy"
                />
              </div>
            </article>

            <!-- Posts Grid / List Card -->
            <section class="ds-card overflow-hidden">
              <!-- Section Header + Sort Pills -->
              <div class="px-4 sm:px-5 py-3.5 border-b border-[var(--ds-color-border)] flex items-center justify-between gap-3 flex-wrap">
                <div class="flex items-center gap-3 flex-wrap">
                  <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)] flex items-center gap-1.5">
                    <span>{{ activeTab === 'saved' ? '收藏' : activeTab === 'liked' ? '点赞' : '文章' }}</span>
                    <span class="text-[0.8125rem] font-normal text-[var(--ds-color-text-3)] tabular-nums">
                      · {{ filteredSortedItems.length }}
                    </span>
                  </h2>

                  <div class="flex items-center gap-2 sm:gap-1.5">
                    <button
                      v-for="s in ([
                        { key: 'latest', label: '最新发布' },
                        { key: 'likes', label: '最多点赞' },
                        { key: 'views', label: '最多浏览' },
                      ] as const)"
                      :key="s.key"
                      type="button"
                      class="h-9 sm:h-7 px-3 sm:px-2.5 rounded-[var(--ds-radius-sm)] text-[0.75rem] font-medium border-0 cursor-pointer transition-colors"
                      :class="sortMode === s.key
                        ? 'bg-[var(--ds-color-brand)] text-white'
                        : 'bg-[var(--ds-color-surface-soft)] text-[var(--ds-color-text-2)] hover:text-[var(--ds-color-text)]'"
                      @click="sortMode = s.key"
                    >
                      {{ s.label }}
                    </button>
                  </div>
                </div>

                <button
                  v-if="activeTab === 'home' && items.length > 6"
                  type="button"
                  class="h-9 sm:h-7 px-3 sm:px-2.5 rounded-[var(--ds-radius-sm)] border border-[var(--ds-color-border)] bg-transparent text-[0.75rem] text-[var(--ds-color-text-2)] hover:text-[var(--ds-color-text)] inline-flex items-center gap-1 cursor-pointer transition-colors"
                  @click="selectTab('posts')"
                >
                  <span>查看更多</span>
                  <IconSvg name="chevron-right" :size="13" />
                </button>
              </div>

              <!-- Error / Loading / Empty / Grid -->
              <div v-if="errorMsg" class="p-8 text-center flex flex-col items-center gap-3">
                <p class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ errorMsg }}</p>
                <button type="button" class="ds-btn ds-btn--sm" @click="loadList(true)">
                  <IconSvg name="refresh" :size="14" /> 重试
                </button>
              </div>

              <div v-else-if="loading" class="p-4 sm:p-5 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div
                  v-for="i in 4"
                  :key="i"
                  class="p-4 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] animate-pulse flex flex-col gap-2.5"
                >
                  <div class="h-4 w-3/5 rounded" style="background: var(--ds-color-surface-sink)" />
                  <div class="h-3 w-full rounded" style="background: var(--ds-color-surface-soft)" />
                  <div class="h-3 w-1/3 rounded" style="background: var(--ds-color-surface-soft)" />
                </div>
              </div>

              <div v-else-if="!filteredSortedItems.length" class="p-10 text-center flex flex-col items-center gap-3">
                <p class="text-[0.9375rem] text-[var(--ds-color-text-3)]">
                  {{ searchText.trim() ? '无匹配文章' : activeTab === 'saved' ? '暂无收藏' : activeTab === 'liked' ? '暂无点赞' : '暂无文章' }}
                </p>
                <RouterLink
                  v-if="!searchText.trim() && (activeTab === 'home' || activeTab === 'posts') && !visitorPreview"
                  to="/compose"
                  class="ds-btn ds-btn--primary ds-btn--sm no-underline"
                >
                  发布文章
                </RouterLink>
              </div>

              <div v-else class="p-4 sm:p-5 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <article
                  v-for="post in filteredSortedItems"
                  :key="post.id"
                  v-memo="[post.title, post.content, post.blockName, post.status, post.likeCount, post.commentCount, post.viewCount, post.createdAt]"
                  class="ds-cv-card group relative rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] bg-[var(--ds-color-surface)] overflow-hidden flex flex-col transition-[border-color,box-shadow] duration-200 hover:border-[var(--ds-color-brand)] hover:shadow-[var(--ds-shadow-card-hover)] focus-within:ring-2 focus-within:ring-[var(--ds-color-focus)]"
                >
                  <div v-if="postCoverUrl(post)" class="relative h-36 overflow-hidden bg-[var(--ds-color-surface-soft)]">
                    <img
                      :src="postCoverUrl(post)!"
                      alt=""
                      class="w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                      loading="lazy"
                    />
                    <div
                      class="absolute inset-x-0 bottom-0 px-2.5 py-1.5 flex items-center justify-between text-[0.75rem] text-white tabular-nums"
                      style="background: linear-gradient(to top, rgba(15,23,42,0.72), transparent)"
                    >
                      <span class="inline-flex items-center gap-2">
                        <span class="inline-flex items-center gap-1"><IconSvg name="eye" :size="12" /> {{ post.viewCount ?? 0 }}</span>
                        <span class="inline-flex items-center gap-1"><IconSvg name="heart" :size="12" /> {{ post.likeCount ?? 0 }}</span>
                      </span>
                      <span>{{ formatRelativeTime(post.createdAt) }}</span>
                    </div>
                  </div>

                  <div class="p-3.5 flex-1 flex flex-col gap-1.5">
                    <div class="flex items-center gap-1.5 min-w-0">
                      <span
                        v-if="post.blockName"
                        class="ds-badge shrink-0"
                        style="background: var(--ds-color-surface-soft); color: var(--ds-color-text-2)"
                      >
                        {{ post.blockName }}
                      </span>
                      <span v-if="post.status === 'pending'" class="ds-badge ds-badge--accent shrink-0">
                        审核中
                      </span>
                    </div>
                    <h3 class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)] line-clamp-1 group-hover:text-[var(--ds-color-brand-text)] transition-colors">
                      <RouterLink
                        :to="`/post/${post.id}`"
                        class="text-inherit no-underline after:absolute after:inset-0 focus:outline-none"
                      >
                        {{ post.title || '无标题' }}
                      </RouterLink>
                    </h3>
                    <p class="text-[0.8125rem] text-[var(--ds-color-text-3)] line-clamp-2 leading-relaxed">
                      {{ extractPlainExcerpt(post.content, 90) }}
                    </p>
                    <div
                      v-if="!postCoverUrl(post)"
                      class="mt-auto pt-2 flex items-center justify-between text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums"
                    >
                      <span>{{ formatRelativeTime(post.createdAt) }}</span>
                      <span class="inline-flex items-center gap-3">
                        <span class="inline-flex items-center gap-1"><IconSvg name="heart" :size="12" /> {{ post.likeCount ?? 0 }}</span>
                        <span class="inline-flex items-center gap-1"><IconSvg name="comment" :size="12" /> {{ post.commentCount ?? 0 }}</span>
                        <span class="inline-flex items-center gap-1"><IconSvg name="eye" :size="12" /> {{ post.viewCount ?? 0 }}</span>
                      </span>
                    </div>
                  </div>
                </article>
              </div>

              <div v-if="activeTab !== 'home'" ref="loadSentinel" class="h-1" />
              <div v-if="loadingMore" class="py-3 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
                加载中…
              </div>
            </section>
          </template>
        </div>

        <!-- Right Sidebar -->
        <aside class="flex flex-col gap-4">
          <!-- Level & Check-in Card -->
          <section class="ds-card p-4 sm:p-5 flex flex-col gap-3">
            <div class="flex items-center justify-between gap-2">
              <h2 class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)]">等级与打卡</h2>
              <span class="text-[0.75rem] font-medium text-[var(--ds-color-brand-text)] tabular-nums">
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

          <!-- Creation Center Card -->
          <section v-if="!visitorPreview" class="ds-card p-4 sm:p-5 flex flex-col gap-3">
            <h2 class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)] flex items-center gap-1.5">
              <IconSvg name="pen" :size="15" class="text-[var(--ds-color-brand-text)]" />
              <span>创作中心</span>
            </h2>

            <div class="grid grid-cols-2 gap-2">
              <RouterLink to="/compose" class="ds-btn ds-btn--sm justify-center no-underline">
                <IconSvg name="pen" :size="14" /> 发布文章
              </RouterLink>
              <RouterLink to="/messages" class="ds-btn ds-btn--sm justify-center no-underline">
                <IconSvg name="mail" :size="14" /> 我的私信
              </RouterLink>
              <button type="button" class="ds-btn ds-btn--sm justify-center" @click="selectTab('saved')">
                <IconSvg name="bookmark" :size="14" /> 我的收藏
              </button>
              <RouterLink
                v-if="auth.canAdmin('overview')"
                to="/admin"
                class="ds-btn ds-btn--sm justify-center no-underline"
              >
                <IconSvg name="shield" :size="14" /> 管理后台
              </RouterLink>
              <button
                v-else
                type="button"
                class="ds-btn ds-btn--sm justify-center"
                @click="selectTab('settings')"
              >
                <IconSvg name="settings" :size="14" /> 资料设置
              </button>
            </div>
          </section>

          <!-- Space Summary Card -->
          <section class="ds-card p-4 sm:p-5 flex flex-col gap-2.5">
            <h2 class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)]">空间概览</h2>
            <div class="flex items-center justify-between text-[0.8125rem]">
              <span class="text-[var(--ds-color-text-3)]">累计阅读</span>
              <span class="text-[var(--ds-color-text)] font-medium tabular-nums">{{ myTotalViews }}</span>
            </div>
            <div class="flex items-center justify-between text-[0.8125rem]">
              <span class="text-[var(--ds-color-text-3)]">累计打卡</span>
              <span class="text-[var(--ds-color-text)] font-medium tabular-nums">{{ auth.user.totalCheckins ?? 0 }} 天</span>
            </div>
            <div class="flex items-center justify-between text-[0.8125rem]">
              <span class="text-[var(--ds-color-text-3)]">身份</span>
              <span class="text-[var(--ds-color-text)] font-medium inline-flex items-center gap-1.5">
                <VerifiedBadges :role="auth.user.role" :is-verified="auth.user.isVerified" size="xs" />
                {{ auth.user.role === 'super_admin' ? '站长 (SuperAdmin)' : auth.user.role === 'admin' ? '管理员 (Admin)' : auth.user.isVerified ? '已认证同学' : '普通用户 (User)' }}
              </span>
            </div>
          </section>
        </aside>
      </div>
    </template>
  </div>
</template>

<style scoped>
.me-hero-scrim {
  background: linear-gradient(
    to top,
    rgba(10, 18, 32, 0.72) 0%,
    rgba(10, 18, 32, 0.34) 48%,
    rgba(10, 18, 32, 0.06) 100%
  );
}
:global([data-theme='dark']) .me-hero-scrim {
  background: linear-gradient(
    to top,
    rgba(8, 12, 22, 0.8) 0%,
    rgba(8, 12, 22, 0.42) 52%,
    rgba(8, 12, 22, 0.16) 100%
  );
}
.me-hero-text {
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.38);
}
.me-hero-pill {
  background: rgba(15, 23, 42, 0.36);
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
}
button.me-hero-pill:hover {
  background: rgba(15, 23, 42, 0.54);
}
</style>
