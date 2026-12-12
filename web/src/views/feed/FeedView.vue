<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { api, ApiError, uploadFileToPresignedUrl, type PostItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import { computeLevelInfo, resolveUserTitles } from '@shared/levels';
import { extractPlainExcerpt, highlightSearchHtml } from '@web/utils/text';
import { formatRelativeTime, resolveAdaptiveNameColor, displayAuthorName } from '@web/utils/format';
import PosterCarousel from '@web/components/PosterCarousel.vue';
import CheckinHeroWidget from '@web/components/CheckinHeroWidget.vue';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import CustomTitleBadges from '@web/components/CustomTitleBadges.vue';
import VerifiedBadges from '@web/components/VerifiedBadges.vue';
import IconSvg from '@web/components/IconSvg.vue';

const ReportModal = defineAsyncComponent(() => import('@web/components/ReportModal.vue'));
const ImageLightbox = defineAsyncComponent(() => import('@web/components/ImageLightbox.vue'));
const InviteCodesPanel = defineAsyncComponent(() => import('@web/components/InviteCodesPanel.vue'));
const UserProfileModal = defineAsyncComponent(() => import('@web/components/UserProfileModal.vue'));

const props = withDefaults(
  defineProps<{
    mode?: 'feed' | 'boards' | 'saved' | 'me';
  }>(),
  { mode: 'feed' }
);

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const prefs = usePrefsStore();
const site = useSiteStore();

const perfLabel = computed(() => {
  const tierMap = { high: '高', balanced: '均衡', low: '流畅' } as const;
  if (prefs.perfMode === 'auto') {
    return `视效：自动(${tierMap[prefs.resolvedPerfTier]})`;
  }
  return prefs.perfMode === 'high' ? '视效：极致' : '视效：流畅';
});

const items = ref<PostItem[]>([]);
const nextCursor = ref<string | null>(null);
const nextOffset = ref<number | null>(null);
const hasMore = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const errorMsg = ref('');
const boardsLoading = ref(false);
const boardsError = ref('');

const reportTargetId = ref('');
const reportOpen = ref(false);
const reportMounted = ref(false);
const lightboxSrc = ref<string | null>(null);
const lightboxMounted = ref(false);
const profileUserId = ref<string | null>(null);
const profileMounted = ref(false);

function openUserProfile(uid: string | null | undefined, isAnonymous?: boolean) {
  if (!uid || isAnonymous) return;
  profileMounted.value = true;
  profileUserId.value = uid;
}
const meTab = ref<'mine' | 'saved' | 'liked'>('mine');
const ME_TABS = ['mine', 'saved', 'liked'] as const;

function onMeTabKeydown(e: KeyboardEvent) {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  e.preventDefault();
  const idx = ME_TABS.indexOf(meTab.value);
  const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : -1) + ME_TABS.length) % ME_TABS.length;
  const nextTab = ME_TABS[nextIdx]!;
  if (nextTab !== meTab.value) {
    meTab.value = nextTab;
    void loadFeed(true);
  }
}

function openLightbox(url: string | null | undefined) {
  if (!url) return;
  lightboxMounted.value = true;
  lightboxSrc.value = url;
}

// Password change form inside /me
const pwdFormOpen = ref(false);
const currentPassword = ref('');
const newPassword = ref('');
const pwdSubmitting = ref(false);

// Profile (nickname + @handle) form inside /me
const profileFormOpen = ref(false);
const profileNickname = ref('');
const profileUsername = ref('');
const profileError = ref('');
const profileSubmitting = ref(false);

const usernameCooldownDays = computed(() => {
  const changedAt = auth.user?.usernameChangedAt;
  if (!changedAt) return 0;
  const ms = Date.parse(changedAt);
  if (!Number.isFinite(ms)) return 0;
  const remain = Math.ceil((ms + 30 * 86400_000 - Date.now()) / 86400_000);
  return Math.max(0, remain);
});

function openProfileForm() {
  profileNickname.value = auth.user?.name ?? '';
  profileUsername.value = auth.user?.username ?? '';
  profileError.value = '';
  profileFormOpen.value = true;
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
    profileFormOpen.value = false;
    return;
  }

  profileSubmitting.value = true;
  try {
    await auth.updateProfile(payload);
    site.notify('资料已更新', 'success');
    profileFormOpen.value = false;
  } catch (err) {
    profileError.value = err instanceof ApiError ? err.message : '保存失败';
  } finally {
    profileSubmitting.value = false;
  }
}

const avatarUploading = ref(false);
const avatarInputRef = ref<HTMLInputElement | null>(null);

async function handleAvatarFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || !auth.user || avatarUploading.value) return;

  profileError.value = '';
  avatarUploading.value = true;
  try {
    const { compressImageForUpload } = await import('@web/utils/image-compress');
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

const activeBlock = computed(() =>
  typeof route.query.block === 'string' ? route.query.block.trim() : ''
);
const searchQuery = computed(() =>
  typeof route.query.q === 'string' ? route.query.q.trim() : ''
);

const showHeroPoster = computed(
  () =>
    site.config.posterEnabled !== false &&
    Array.isArray(site.config.posterSlides) &&
    site.config.posterSlides.some((s) => Boolean(s?.url))
);

const HOME_HOT_LIMIT = 6;

const hotItems = computed(() =>
  [...items.value]
    .sort((a, b) => {
      const scoreA = (a.likeCount ?? 0) * 2 + (a.commentCount ?? 0);
      const scoreB = (b.likeCount ?? 0) * 2 + (b.commentCount ?? 0);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    })
    .slice(0, HOME_HOT_LIMIT)
);

const visibleItems = computed(() =>
  props.mode === 'feed' && !searchQuery.value ? hotItems.value : items.value
);

const levelInfo = computed(() =>
  auth.user ? computeLevelInfo(auth.user.exp ?? 0, auth.user.level ?? 1) : null
);
const userTitles = computed(() =>
  auth.user
    ? resolveUserTitles({
        level: auth.user.level,
        role: auth.user.role,
        specialTitle: auth.user.specialTitle,
      })
    : null
);

const loadSentinel = ref<HTMLElement | null>(null);
let observer: IntersectionObserver | null = null;
let loadSeq = 0;
const likeInFlight = new Set<string>();
const bookmarkInFlight = new Set<string>();

function appendUniquePosts(existing: PostItem[], incoming: PostItem[]): PostItem[] {
  const seen = new Set(existing.map((p) => p.id));
  const unique = incoming.filter((p) => !seen.has(p.id));
  return [...existing, ...unique];
}

// Sliding underline indicator for /me tabs
const meTabListRef = ref<HTMLElement | null>(null);
const meIndicator = ref({ left: 0, width: 0, ready: false, animated: false });

function updateMeIndicator() {
  const container = meTabListRef.value;
  if (!container) {
    meIndicator.value.ready = false;
    return;
  }
  const activeEl = container.querySelector<HTMLElement>('button[aria-selected="true"]');
  if (!activeEl) {
    meIndicator.value.ready = false;
    return;
  }
  const wasReady = meIndicator.value.ready;
  meIndicator.value = {
    left: activeEl.offsetLeft,
    width: activeEl.offsetWidth,
    ready: true,
    animated: wasReady,
  };
  if (!wasReady && typeof requestAnimationFrame !== 'undefined') {
    requestAnimationFrame(() => {
      meIndicator.value.animated = true;
    });
  }
}

function onWindowResize() {
  updateMeIndicator();
}

function selectBlock(slug: string) {
  router.push({
    path: '/articles',
    query: {
      ...(slug ? { block: slug } : {}),
      ...(searchQuery.value ? { q: searchQuery.value } : {}),
    },
  });
}

function clearSearch() {
  router.push({
    path: '/',
    query: activeBlock.value ? { block: activeBlock.value } : {},
  });
}

const blockSlugByName = computed(() => {
  const map = new Map<string, string>();
  for (const b of site.blocks) {
    map.set(b.name, b.slug);
  }
  return map;
});

const renderedRowMap = computed(() => {
  const q = searchQuery.value;
  const map = new Map<string, { titleHtml: string; excerptHtml: string; specialTitle: string | null }>();
  for (const post of visibleItems.value) {
    map.set(post.id, {
      titleHtml: highlightSearchHtml(post.title || '无标题', q),
      excerptHtml: post.content ? highlightSearchHtml(extractPlainExcerpt(post.content, 150), q) : '',
      specialTitle: post.isAnonymous
        ? null
        : resolveUserTitles({
            level: post.authorLevel ?? 1,
            role: post.authorRole ?? 'user',
            specialTitle: post.authorSpecialTitle ?? null,
          }).specialTitle,
    });
  }
  return map;
});

async function onLike(post: PostItem) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  if (likeInFlight.has(post.id)) return;
  likeInFlight.add(post.id);
  const prevLiked = Boolean(post.liked);
  const prevCount = Number(post.likeCount ?? 0);
  post.liked = !prevLiked;
  post.likeCount = Math.max(0, prevCount + (post.liked ? 1 : -1));
  try {
    const res = await api.toggleLike(post.id);
    post.liked = res.liked;
    post.likeCount = res.likeCount;
  } catch (err) {
    post.liked = prevLiked;
    post.likeCount = prevCount;
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    likeInFlight.delete(post.id);
  }
}

async function onBookmark(post: PostItem) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  if (bookmarkInFlight.has(post.id)) return;
  bookmarkInFlight.add(post.id);
  const prev = Boolean(post.bookmarked);
  post.bookmarked = !prev;
  try {
    const res = await api.toggleBookmark(post.id);
    post.bookmarked = res.bookmarked;
    site.notify(res.bookmarked ? '已收藏' : '已取消收藏', 'success', 1800);
  } catch (err) {
    post.bookmarked = prev;
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    bookmarkInFlight.delete(post.id);
  }
}

async function loadBoards(force = false) {
  if (!force && site.blocks.length > 0 && Date.now() - site.lastBlocksFetchAt < 30_000) {
    return;
  }
  boardsLoading.value = true;
  boardsError.value = '';
  try {
    const res = await api.listBlocks();
    site.blocks = res.blocks || [];
    site.lastBlocksFetchAt = Date.now();
  } catch (err) {
    boardsError.value = err instanceof ApiError ? err.message : '加载板块失败';
  } finally {
    boardsLoading.value = false;
  }
}

async function loadFeed(reset = true) {
  if (props.mode === 'boards') {
    await loadBoards();
    return;
  }
  if ((props.mode === 'saved' || props.mode === 'me') && !auth.isLoggedIn) {
    loadSeq += 1;
    items.value = [];
    hasMore.value = false;
    nextCursor.value = null;
    nextOffset.value = null;
    errorMsg.value = '';
    loading.value = false;
    loadingMore.value = false;
    return;
  }

  if (!reset && (loading.value || loadingMore.value || !hasMore.value)) return;
  const seq = ++loadSeq;

  if (reset) {
    loading.value = true;
    loadingMore.value = false;
    errorMsg.value = '';
    nextCursor.value = null;
    nextOffset.value = null;
  } else {
    loadingMore.value = true;
  }

  try {
    if (props.mode === 'feed' && searchQuery.value) {
      const res = await api.search({
        q: searchQuery.value,
        block: activeBlock.value || undefined,
        limit: 30,
      });
      if (seq !== loadSeq) return;
      items.value = res.items || res.posts || [];
      hasMore.value = false;
      nextCursor.value = null;
      nextOffset.value = null;
    } else if (props.mode === 'saved') {
      const res = await api.listPosts({
        saved: 1,
        limit: 30,
        offset: reset ? 0 : (nextOffset.value ?? items.value.length),
      });
      if (seq !== loadSeq) return;
      const fetched = res.items || res.posts || [];
      const nextItems = reset ? fetched : appendUniquePosts(items.value, fetched);
      const added = reset ? nextItems.length : nextItems.length - items.value.length;
      items.value = nextItems;
      nextOffset.value = res.nextOffset ?? null;
      hasMore.value = Boolean(res.hasMore && res.nextOffset !== null && fetched.length > 0 && added > 0);
    } else if (props.mode === 'me') {
      const offset = reset ? 0 : (nextOffset.value ?? items.value.length);
      const query =
        meTab.value === 'saved'
          ? { saved: 1, limit: 30, offset }
          : meTab.value === 'liked'
            ? { liked: 1, limit: 30, offset }
            : { mine: 1, limit: 30, offset };
      const res = await api.listPosts(query);
      if (seq !== loadSeq) return;
      const fetched = res.items || res.posts || [];
      const nextItems = reset ? fetched : appendUniquePosts(items.value, fetched);
      const added = reset ? nextItems.length : nextItems.length - items.value.length;
      items.value = nextItems;
      nextOffset.value = res.nextOffset ?? null;
      hasMore.value = Boolean(res.hasMore && res.nextOffset !== null && fetched.length > 0 && added > 0);
    } else {
      const res = await api.getRecommend({
        block: activeBlock.value || undefined,
        cursor: reset ? undefined : nextCursor.value || undefined,
        limit: props.mode === 'feed' ? 20 : site.config.perPage || 20,
        includePinned: 0,
      });
      if (seq !== loadSeq) return;
      const fetched = res.items || [];
      items.value = reset ? fetched : appendUniquePosts(items.value, fetched);
      nextCursor.value = props.mode === 'feed' ? null : (res.nextCursor ?? null);
      hasMore.value = props.mode === 'feed' ? false : Boolean(res.hasMore && res.nextCursor);
    }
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

function openReport(postId: string) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  reportTargetId.value = postId;
  reportMounted.value = true;
  reportOpen.value = true;
}

function onRowClick(e: MouseEvent, postId: string) {
  const target = e.target as HTMLElement | null;
  if (target?.closest('a, button, input, textarea, select')) return;
  if (window.getSelection?.()?.toString().trim()) return;
  void router.push(`/post/${postId}`);
}

const pwdError = ref('');

async function handleChangePassword() {
  pwdError.value = '';
  if (newPassword.value.length < 8 || newPassword.value.length > 128) {
    pwdError.value = '新密码需为 8–128 位';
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
    pwdFormOpen.value = false;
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

let wasAuthInitialized = auth.initialized;

watch(
  () => [props.mode, activeBlock.value, searchQuery.value, auth.isLoggedIn] as const,
  (next, prev) => {
    const initializedBefore = wasAuthInitialized;
    wasAuthInitialized = auth.initialized;
    if (prev) {
      const onlyAuthChanged =
        next[0] === prev[0] && next[1] === prev[1] && next[2] === prev[2] && next[3] !== prev[3];
      if (onlyAuthChanged && !initializedBefore && next[0] !== 'saved' && next[0] !== 'me') {
        return;
      }
    }
    loadFeed(true);
  },
  { immediate: true }
);

watch(
  () => [meTab.value, props.mode, auth.isLoggedIn],
  () => {
    void nextTick(() => updateMeIndicator());
  },
  { immediate: true }
);

onMounted(() => {
  void nextTick(() => updateMeIndicator());
  window.addEventListener('resize', onWindowResize, { passive: true });
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && hasMore.value && !loading.value && !loadingMore.value) {
          loadFeed(false);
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
  window.removeEventListener('resize', onWindowResize);
  observer?.disconnect();
});
</script>

<template>
  <div class="max-w-[1160px] mx-auto flex flex-col gap-4">
    <!-- Mode: Boards Directory / Profile / Saved / Homepage Hero -->
    <Transition name="ds-fade" mode="out-in">
      <div v-if="mode === 'boards'" key="mode-boards" class="ds-card p-4 sm:p-5 flex flex-col gap-4">
        <div class="flex items-center justify-between gap-3">
          <h1 class="text-[1.0625rem] font-semibold">板块</h1>
          <RouterLink to="/compose" class="ds-btn ds-btn--primary ds-btn--sm no-underline">
            <IconSvg name="pen" :size="14" /> 发帖
          </RouterLink>
        </div>

        <Transition name="ds-fade" mode="out-in">
          <div v-if="boardsError" key="boards-error" class="p-8 text-center flex flex-col items-center gap-3">
            <p class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ boardsError }}</p>
            <button type="button" class="ds-btn ds-btn--sm" @click="loadBoards(true)">
              <IconSvg name="refresh" :size="14" /> 重试
            </button>
          </div>

          <div v-else-if="boardsLoading && !site.blocks.length" key="boards-loading" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div v-for="i in 6" :key="i" class="p-4 rounded-[var(--ds-radius-lg)] border border-[var(--ds-color-border)] animate-pulse flex flex-col gap-2">
              <div class="h-4 w-1/2 rounded" style="background: var(--ds-color-surface-sink)" />
              <div class="h-3.5 w-4/5 rounded" style="background: var(--ds-color-surface-soft)" />
              <div class="h-3 w-1/4 rounded mt-2" style="background: var(--ds-color-surface-soft)" />
            </div>
          </div>

          <div v-else-if="!site.blocks.length" key="boards-empty" class="p-8 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
            暂无可用板块
          </div>

          <div v-else key="boards-grid" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <button
              v-for="b in site.blocks"
              :key="b.id"
              type="button"
              class="p-4 rounded-[var(--ds-radius-lg)] border border-[var(--ds-color-border)] text-left w-full flex flex-col gap-2 cursor-pointer transition-[border-color,box-shadow] duration-200 hover:border-[var(--ds-color-brand)] hover:shadow-[var(--ds-shadow-card-hover)]"
              style="background: var(--ds-color-surface)"
              @click="selectBlock(b.slug)"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-[0.9375rem] font-semibold text-[var(--ds-color-text)]">{{ b.name }}</span>
                <div class="flex items-center gap-1.5">
                  <span v-if="b.isPrivate" class="ds-badge ds-badge--accent">
                    <IconSvg name="lock" :size="12" /> 私密
                  </span>
                  <span v-if="b.isAnonymous" class="ds-badge ds-badge--brand">匿名</span>
                </div>
              </div>
              <p v-if="b.description" class="text-[0.8125rem] text-[var(--ds-color-text-3)] leading-relaxed">
                {{ b.description }}
              </p>
              <div class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums mt-auto pt-1">
                {{ b.postCount ?? 0 }} 篇
              </div>
            </button>
          </div>
        </Transition>
      </div>

      <!-- Mode: Profile (/me) -->
      <div v-else-if="mode === 'me'" key="mode-me" class="flex flex-col gap-4">
        <Transition name="ds-fade" mode="out-in">
          <div v-if="!auth.isLoggedIn || !auth.user" key="me-guest" class="ds-card p-8 text-center flex flex-col items-center gap-3">
            <AvatarBadge ghost size="xl" />
            <h2 class="text-[1rem] font-semibold">未登录</h2>
            <button type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">
              登录
            </button>
          </div>

          <div v-else key="me-user" class="flex flex-col gap-4">
            <section class="ds-card p-4 sm:p-5 flex flex-col gap-4">
              <div class="flex items-start justify-between gap-4 flex-wrap">
                <div class="flex items-center gap-3.5 min-w-0">
                  <AvatarBadge
                    :name="auth.user.name"
                    :avatar-url="auth.user.avatarUrl"
                    :role="auth.user.role"
                    :level="auth.user.level"
                    :name-color="auth.user.nameColor"
                    size="xl"
                    show-level
                  />
                  <div class="min-w-0">
                    <div class="flex items-center gap-2 flex-wrap">
                      <h1 class="text-[1.125rem] font-semibold truncate">{{ auth.user.name }}</h1>
                      <VerifiedBadges :role="auth.user.role" :is-verified="auth.user.isVerified" size="md" />
                      <CustomTitleBadges :titles="auth.user.customTitles" />
                    </div>
                    <p class="text-[0.8125rem] text-[var(--ds-color-text-3)] mt-0.5 tabular-nums flex items-center gap-x-3 gap-y-0.5 flex-wrap">
                      <span>@{{ auth.user.username || '—' }}</span>
                      <span>连续打卡 {{ auth.user.checkinStreak ?? 0 }} 天</span>
                    </p>
                  </div>
                </div>

                <div class="grid grid-cols-2 gap-2 w-full sm:w-auto sm:flex sm:items-center sm:flex-wrap">
                  <button
                    type="button"
                    class="ds-btn ds-btn--sm col-span-2 sm:col-span-1"
                    title="切换性能档位"
                    @click="prefs.cyclePerfMode()"
                  >
                    {{ perfLabel }}
                  </button>
                  <button type="button" class="ds-btn ds-btn--sm" @click="pwdFormOpen = !pwdFormOpen">
                    修改密码
                  </button>
                  <button type="button" class="ds-btn ds-btn--sm" @click="openProfileForm">
                    修改资料
                  </button>
                  <button type="button" class="ds-btn ds-btn--danger ds-btn--sm" @click="handleLogout">
                    <IconSvg name="logout" :size="14" /> 退出登录
                  </button>
                </div>
              </div>

              <div v-if="levelInfo" class="flex flex-col gap-1.5">
                <div class="flex items-center justify-between text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
                  <span>{{ levelInfo.levelTitle }} {{ levelInfo.exp }} EXP</span>
                  <span v-if="!levelInfo.isMax">距下一级 {{ Math.max(0, levelInfo.nextLevelExp - levelInfo.exp) }} EXP</span>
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

              <Transition name="ds-expand">
                <form
                  v-if="profileFormOpen"
                  class="pt-4 border-t border-[var(--ds-color-border)] grid grid-cols-1 sm:grid-cols-2 gap-3"
                  @submit.prevent="handleSaveProfile"
                >
                  <div class="sm:col-span-2 flex items-center gap-3 flex-wrap">
                    <AvatarBadge
                      :name="auth.user.name"
                      :avatar-url="auth.user.avatarUrl"
                      :role="auth.user.role"
                      :level="auth.user.level"
                      :name-color="auth.user.nameColor"
                      size="lg"
                    />
                    <input
                      ref="avatarInputRef"
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      class="sr-only"
                      @change="handleAvatarFileChange"
                    />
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
                  <input
                    v-model="profileNickname"
                    type="text"
                    maxlength="24"
                    class="ds-input"
                    placeholder="昵称"
                    aria-label="昵称"
                    required
                  />
                  <input
                    v-model="profileUsername"
                    type="text"
                    maxlength="32"
                    class="ds-input"
                    placeholder="@ 名称"
                    aria-label="@ 名称"
                    :disabled="usernameCooldownDays > 0"
                  />
                  <Transition name="ds-expand">
                    <p
                      v-if="profileError"
                      class="sm:col-span-2 px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
                      style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
                    >
                      {{ profileError }}
                    </p>
                  </Transition>
                  <div class="sm:col-span-2 flex justify-end gap-2">
                    <button type="button" class="ds-btn ds-btn--sm" @click="profileFormOpen = false; profileError = ''">取消</button>
                    <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="profileSubmitting">
                      {{ profileSubmitting ? '保存中…' : '保存' }}
                    </button>
                  </div>
                </form>
              </Transition>

              <Transition name="ds-expand">
                <form
                  v-if="pwdFormOpen"
                  class="pt-4 border-t border-[var(--ds-color-border)] grid grid-cols-1 sm:grid-cols-2 gap-3"
                  @submit.prevent="handleChangePassword"
                >
                  <input
                    v-model="currentPassword"
                    type="password"
                    autocomplete="current-password"
                    class="ds-input"
                    placeholder="当前密码"
                    aria-label="当前密码"
                    required
                  />
                  <input
                    v-model="newPassword"
                    type="password"
                    autocomplete="new-password"
                    minlength="8"
                    maxlength="128"
                    class="ds-input"
                    placeholder="新密码（8–128 位）"
                    aria-label="新密码"
                    required
                  />
                  <Transition name="ds-expand">
                    <p
                      v-if="pwdError"
                      class="sm:col-span-2 px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
                      style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
                    >
                      {{ pwdError }}
                    </p>
                  </Transition>
                  <div class="sm:col-span-2 flex justify-end gap-2">
                    <button type="button" class="ds-btn ds-btn--sm" @click="pwdFormOpen = false; pwdError = ''">取消</button>
                    <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="pwdSubmitting">
                      {{ pwdSubmitting ? '保存中…' : '保存' }}
                    </button>
                  </div>
                </form>
              </Transition>
            </section>

            <InviteCodesPanel />
          </div>
        </Transition>
      </div>

      <!-- Mode: Saved (/saved) -->
      <div v-else-if="mode === 'saved' && !auth.isLoggedIn" key="mode-saved-guest" class="ds-card p-8 text-center flex flex-col items-center gap-3">
        <p class="text-[0.875rem] text-[var(--ds-color-text-3)]">请先登录</p>
        <button type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录</button>
      </div>

      <!-- Mode: Main Homepage (Luogu-style Unified Hero Card: Poster + Big Calendar Check-in, NO Pinned Posts) -->
      <div v-else-if="mode === 'feed'" key="mode-feed">
        <h1 class="sr-only">三初校园墙 · 西安高新区第三初级中学校园墙与表白墙</h1>
        <Transition name="ds-expand">
          <section
            v-if="!searchQuery"
            class="ds-card p-4 sm:p-6"
          >
            <div
              class="grid grid-cols-1 gap-4 sm:gap-6 items-center"
              :class="showHeroPoster ? 'lg:grid-cols-[minmax(0,1fr)_300px]' : ''"
            >
              <PosterCarousel v-if="showHeroPoster" :slides="site.config.posterSlides" />
              <CheckinHeroWidget />
            </div>
          </section>
        </Transition>
      </div>
    </Transition>

    <!-- Articles Section: Homepage shows curated Hot Articles; /me & /saved show user lists -->
    <Transition name="ds-fade">
      <div v-if="mode !== 'boards' && (mode === 'feed' || auth.isLoggedIn)">
      <section class="ds-card overflow-hidden min-w-0">
      <!-- Header -->
      <div class="px-4 sm:px-6 border-b border-[var(--ds-color-border)] flex items-center justify-between gap-3 flex-wrap">
        <div v-if="mode === 'feed'" class="py-3.5 flex items-baseline gap-2.5">
          <h2 class="text-[1.125rem] font-semibold tracking-[-0.02em] text-[var(--ds-color-text)]">
            热门文章
          </h2>
        </div>

        <div
          v-else-if="mode === 'me'"
          ref="meTabListRef"
          role="tablist"
          aria-label="我的内容分类"
          class="relative flex items-center gap-5 -mb-px"
          @keydown="onMeTabKeydown"
        >
          <button
            v-for="tab in ([
              { key: 'mine', label: '我的文章' },
              { key: 'saved', label: '收藏' },
              { key: 'liked', label: '点赞' },
            ] as const)"
            :key="tab.key"
            type="button"
            role="tab"
            :aria-selected="meTab === tab.key"
            class="relative py-3.5 px-0.5 text-[0.875rem] border-0 bg-transparent cursor-pointer transition-colors duration-200"
            :class="meTab === tab.key ? 'font-semibold text-[var(--ds-color-text)]' : 'font-normal text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-text)]'"
            @click="meTab = tab.key; loadFeed(true)"
          >
            {{ tab.label }}
          </button>
          <span
            aria-hidden="true"
            class="pointer-events-none absolute left-0 bottom-0 h-[2px] rounded-full will-change-transform"
            :style="{
              background: 'var(--ds-color-text)',
              width: `${meIndicator.width}px`,
              transform: `translate3d(${meIndicator.left}px, 0, 0)`,
              opacity: meIndicator.ready ? 1 : 0,
              transition: meIndicator.animated
                ? 'transform 260ms var(--ds-ease), width 260ms var(--ds-ease), opacity 150ms var(--ds-ease)'
                : 'none',
            }"
          />
          <span class="text-[0.8125rem] text-[var(--ds-color-muted)] tabular-nums">{{ visibleItems.length }}</span>
        </div>

        <h2 v-else class="py-3.5 text-[1.125rem] font-semibold tracking-[-0.02em]">
          收藏
          <span class="ml-1.5 text-[0.8125rem] font-normal text-[var(--ds-color-muted)] tabular-nums">{{ visibleItems.length }}</span>
        </h2>

        <div class="flex items-center gap-2 ml-auto py-2">
          <RouterLink
            v-if="mode === 'feed' && !searchQuery"
            to="/articles"
            class="text-[0.875rem] font-medium text-[var(--ds-color-brand-text)] hover:underline no-underline"
          >
            查看全部文章 →
          </RouterLink>
          <Transition name="ds-pop">
            <div
              v-if="searchQuery"
              class="inline-flex items-center gap-1 pl-3 pr-1 h-8 rounded-full text-[0.75rem]"
              style="background: var(--ds-color-surface-soft); border: 1px solid var(--ds-color-border)"
            >
              <span>“{{ searchQuery }}” {{ visibleItems.length }}</span>
              <button
                type="button"
                class="w-8 h-8 rounded-full inline-flex items-center justify-center border-0 bg-transparent p-0 text-[var(--ds-color-text-3)] hover:bg-[var(--ds-color-surface-sink)] hover:text-[var(--ds-color-text)] cursor-pointer transition-colors"
                aria-label="清除搜索"
                @click="clearSearch"
              >
                <IconSvg name="x" :size="12" />
              </button>
            </div>
          </Transition>
        </div>
      </div>

      <!-- Error / Loading / Empty / List -->
      <Transition name="ds-fade" mode="out-in">
        <div v-if="errorMsg" key="error" class="p-8 text-center flex flex-col items-center gap-3">
          <p class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ errorMsg }}</p>
          <button type="button" class="ds-btn ds-btn--sm" @click="loadFeed(true)">
            <IconSvg name="refresh" :size="14" /> 重试
          </button>
        </div>

        <div v-else-if="loading" key="loading" class="px-4 sm:px-6 py-2">
          <div v-for="i in 4" :key="i" class="py-5 animate-pulse flex flex-col gap-2.5 border-b border-[var(--ds-color-border)] last:border-b-0">
            <div class="h-4.5 w-2/5 rounded" style="background: var(--ds-color-surface-sink)" />
            <div class="h-3.5 w-4/5 rounded" style="background: var(--ds-color-surface-soft)" />
            <div class="h-3 w-1/4 rounded" style="background: var(--ds-color-surface-soft)" />
          </div>
        </div>

        <div v-else-if="!visibleItems.length" key="empty" class="p-10 text-center flex flex-col items-center gap-3">
          <p class="text-[0.9375rem] text-[var(--ds-color-text-3)]">
            {{ searchQuery ? '无匹配文章' : mode === 'saved' ? '暂无收藏' : '暂无文章' }}
          </p>
          <RouterLink v-if="!searchQuery" to="/compose" class="ds-btn ds-btn--primary ds-btn--sm no-underline">
            发帖
          </RouterLink>
        </div>

        <!-- Editorial Article Rows (Strict Left Alignment, Inset Dividers, Quiet Meta) -->
        <TransitionGroup v-else key="list" name="ds-list" tag="div" class="relative">
        <article
          v-for="(post, idx) in visibleItems"
          :key="post.id"
          v-memo="[
            post.liked,
            post.likeCount,
            post.bookmarked,
            post.commentCount,
            post.viewCount,
            post.isPinned,
            post.status,
            post.title,
            post.content,
            post.blockName,
            searchQuery,
            mode === 'feed' && !searchQuery ? idx : -1,
          ]"
          class="group/row ds-cv-row relative px-4 sm:px-6 py-4 sm:py-5 flex items-start justify-between gap-3 sm:gap-5 cursor-pointer transition-colors hover:bg-[var(--td-bg-color-container-hover)]"
          @click="onRowClick($event, post.id)"
        >
          <div
            v-if="idx > 0"
            aria-hidden="true"
            class="pointer-events-none absolute top-0 left-4 right-4 sm:left-6 sm:right-6 h-px"
            style="background: var(--ds-color-border)"
          />
          <div class="flex-1 min-w-0 flex flex-col">
            <!-- Title Row (Strictly Left-Aligned) -->
            <div class="flex items-baseline gap-2 flex-wrap">
              <span
                v-if="mode === 'feed' && !searchQuery"
                class="text-[0.875rem] font-semibold tabular-nums mr-0.5"
                :style="{ color: idx < 3 ? 'var(--ds-color-brand-text)' : 'var(--ds-color-muted)' }"
              >
                {{ String(idx + 1).padStart(2, '0') }}
              </span>
              <span v-if="post.isPinned" class="inline-flex items-center text-[var(--ds-color-accent-text)] shrink-0 translate-y-[1px]" title="置顶" aria-label="置顶">
                <IconSvg name="pin" :size="14" />
              </span>
              <RouterLink
                :to="`/post/${post.id}`"
                class="text-[1rem] sm:text-[1.0625rem] font-semibold leading-[1.42] tracking-[-0.015em] text-[var(--ds-color-text)] hover:text-[var(--ds-color-brand-text)] no-underline break-words transition-colors"
                v-html="renderedRowMap.get(post.id)?.titleHtml || ''"
              />
              <span v-if="post.status === 'pending'" class="ds-badge ds-badge--accent shrink-0">审核中</span>
              <span v-else-if="post.status === 'folded'" class="ds-badge ds-badge--danger shrink-0">已折叠</span>
              <span v-if="post.poll?.options?.length" class="inline-flex items-center text-[var(--ds-color-muted)] shrink-0" title="含投票" aria-label="含投票">
                <IconSvg name="poll" :size="13" />
              </span>
            </div>

            <!-- Concise Snippet -->
            <p
              v-if="post.content"
              class="mt-1.5 text-[0.9375rem] leading-[1.6] text-[var(--ds-color-text-2)] line-clamp-2 break-words max-w-[68ch]"
              v-html="renderedRowMap.get(post.id)?.excerptHtml || ''"
            />

            <!-- Quiet Author + Board Meta + Compact Actions -->
            <div class="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3 text-[0.8125rem] text-[var(--ds-color-muted)]">
              <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                <button
                  v-if="!post.isAnonymous && post.authorId"
                  type="button"
                  class="inline-flex items-center gap-1.5 min-w-0 border-0 bg-transparent p-0 cursor-pointer text-left group/author"
                  @click="openUserProfile(post.authorId, post.isAnonymous)"
                >
                  <AvatarBadge
                    :name="post.authorName"
                    :avatar-url="post.authorAvatarUrl"
                    :role="post.authorRole"
                    :level="post.authorLevel"
                    :name-color="post.authorNameColor"
                    size="xs"
                  />
                  <span
                    class="font-medium truncate max-w-[9em] sm:max-w-none text-[var(--ds-color-text-2)] group-hover/author:underline"
                    :style="post.authorNameColor ? { color: resolveAdaptiveNameColor(post.authorNameColor, post.authorRole, post.authorLevel) } : undefined"
                  >
                    {{ displayAuthorName(post) }}
                  </span>
                </button>
                <template v-else>
                  <AvatarBadge
                    :name="post.isAnonymous ? '匿名同学' : post.authorName"
                    :avatar-url="post.isAnonymous ? null : post.authorAvatarUrl"
                    :role="post.authorRole"
                    :level="post.authorLevel"
                    :name-color="post.authorNameColor"
                    :anonymous="Boolean(post.isAnonymous)"
                    size="xs"
                  />
                  <span
                    class="font-medium truncate max-w-[9em] sm:max-w-none text-[var(--ds-color-text-2)]"
                    :style="!post.isAnonymous && post.authorNameColor ? { color: resolveAdaptiveNameColor(post.authorNameColor, post.authorRole, post.authorLevel) } : undefined"
                  >
                    {{ displayAuthorName(post) }}
                  </span>
                </template>
                <VerifiedBadges
                  v-if="!post.isAnonymous"
                  :role="post.authorRole"
                  :is-verified="post.authorIsVerified"
                  size="xs"
                />
                <span v-if="!post.isAnonymous && post.authorLevel" class="hidden sm:inline text-[0.75rem] opacity-75 tabular-nums">
                  Lv{{ post.authorLevel }}
                </span>
                <CustomTitleBadges
                  v-if="!post.isAnonymous"
                  :titles="post.authorCustomTitles"
                  size="sm"
                />
                <span aria-hidden="true" class="opacity-40">·</span>
                <span class="tabular-nums">{{ formatRelativeTime(post.createdAt) }}</span>
                <template v-if="post.blockName">
                  <span aria-hidden="true" class="opacity-40">·</span>
                  <button
                    type="button"
                    class="border-0 bg-transparent p-0 text-[0.8125rem] text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-brand-text)] cursor-pointer transition-colors"
                    @click="selectBlock(post.blockSlug || blockSlugByName.get(post.blockName) || '')"
                  >
                    {{ post.blockName }}
                  </button>
                </template>
              </div>

              <div class="flex items-center gap-1 sm:gap-1 self-end sm:self-auto -mr-1.5 sm:mr-0">
                <span
                  v-if="(post.viewCount ?? 0) > 0"
                  class="hidden sm:inline-flex items-center gap-1 px-1.5 text-[0.8125rem] text-[var(--ds-color-muted)] tabular-nums"
                  title="浏览"
                >
                  <IconSvg name="eye" :size="13" /> {{ post.viewCount }}
                </span>
                <button
                  type="button"
                  class="ds-btn ds-btn--ghost ds-btn--sm !h-8 sm:!h-7 !px-2 tabular-nums"
                  :style="post.liked ? { color: 'var(--ds-color-danger)' } : undefined"
                  aria-label="点赞"
                  @click="onLike(post)"
                >
                  <Transition name="ds-icon-swap" mode="out-in">
                    <IconSvg
                      :key="post.liked ? 'liked' : 'unliked'"
                      :name="post.liked ? 'heart-filled' : 'heart'"
                      :size="14"
                    />
                  </Transition>
                  <span>{{ post.likeCount ?? 0 }}</span>
                </button>
                <RouterLink
                  :to="`/post/${post.id}#comments`"
                  class="ds-btn ds-btn--ghost ds-btn--sm !h-8 sm:!h-7 !px-2 tabular-nums no-underline"
                  aria-label="评论"
                >
                  <IconSvg name="comment" :size="14" />
                  <span>{{ post.commentCount ?? 0 }}</span>
                </RouterLink>
                <button
                  type="button"
                  class="ds-btn ds-btn--ghost ds-btn--sm !h-8 sm:!h-7 !px-2"
                  :style="post.bookmarked ? { color: 'var(--ds-color-brand-text)' } : undefined"
                  aria-label="收藏"
                  @click="onBookmark(post)"
                >
                  <Transition name="ds-icon-swap" mode="out-in">
                    <IconSvg
                      :key="post.bookmarked ? 'saved' : 'unsaved'"
                      :name="post.bookmarked ? 'bookmark-filled' : 'bookmark'"
                      :size="14"
                    />
                  </Transition>
                </button>
                <button
                  type="button"
                  class="ds-btn ds-btn--ghost ds-btn--sm !h-8 sm:!h-7 !px-1.5 sm:opacity-55 sm:group-hover/row:opacity-100 sm:group-focus-within/row:opacity-100 sm:focus-visible:opacity-100 transition-opacity"
                  aria-label="举报"
                  title="举报"
                  @click="openReport(post.id)"
                >
                  <IconSvg name="flag" :size="13" />
                </button>
              </div>
            </div>
          </div>

          <!-- Optional Right Thumbnail -->
          <button
            v-if="post.media?.[0]?.url"
            type="button"
            aria-label="预览图片"
            class="block w-[84px] h-[58px] sm:w-[120px] sm:h-[80px] shrink-0 rounded-[var(--ds-radius-md)] overflow-hidden border border-[var(--ds-color-border)] p-0 bg-[var(--ds-color-surface-soft)] cursor-zoom-in"
            @click="openLightbox(post.media[0].url)"
          >
            <img
              :src="post.media[0].url"
              alt=""
              width="120"
              height="80"
              loading="lazy"
              decoding="async"
              referrerpolicy="no-referrer"
              class="w-full h-full object-cover block transition-transform duration-300 ease-out group-hover/row:scale-[1.03]"
            />
          </button>
        </article>
        </TransitionGroup>
      </Transition>

      <!-- Footer -->
      <Transition name="ds-fade">
        <div
          v-if="visibleItems.length"
          ref="loadSentinel"
          class="px-4 sm:px-5 py-4 border-t border-[var(--ds-color-border)] flex justify-center"
        >
          <Transition name="ds-fade" mode="out-in">
            <RouterLink
              v-if="mode === 'feed' && !searchQuery"
              key="footer-all"
              to="/articles"
              class="ds-btn ds-btn--sm no-underline"
            >
              查看全部文章 →
            </RouterLink>
            <button
              v-else-if="hasMore"
              key="footer-more"
              type="button"
              class="ds-btn ds-btn--sm"
              :disabled="loadingMore"
              @click="loadFeed(false)"
            >
              {{ loadingMore ? '加载中…' : '加载更多' }}
            </button>
            <span v-else key="footer-end" class="text-[0.8125rem] text-[var(--ds-color-muted)]">· 已显示全部 ·</span>
          </Transition>
        </div>
      </Transition>
      </section>
    </div>
    </Transition>

    <ReportModal
      v-if="reportMounted"
      :open="reportOpen"
      target-type="post"
      :target-id="reportTargetId"
      @close="reportOpen = false"
      @submitted="loadFeed(true)"
    />
    <ImageLightbox v-if="lightboxMounted" :src="lightboxSrc" @close="lightboxSrc = null" />
    <UserProfileModal
      v-if="profileMounted"
      :open="Boolean(profileUserId)"
      :user-id="profileUserId"
      @close="profileUserId = null"
    />
  </div>
</template>
