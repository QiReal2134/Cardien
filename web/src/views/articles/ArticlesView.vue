<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { api, ApiError, type PostItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { resolveUserTitles } from '@shared/levels';
import { extractPlainExcerpt, highlightSearchHtml } from '@web/utils/text';
import { formatRelativeTime, resolveAdaptiveNameColor, displayAuthorName } from '@web/utils/format';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import CustomTitleBadges from '@web/components/CustomTitleBadges.vue';
import IconSvg from '@web/components/IconSvg.vue';

const ReportModal = defineAsyncComponent(() => import('@web/components/ReportModal.vue'));
const ImageLightbox = defineAsyncComponent(() => import('@web/components/ImageLightbox.vue'));
const UserProfileModal = defineAsyncComponent(() => import('@web/components/UserProfileModal.vue'));

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const site = useSiteStore();

const items = ref<PostItem[]>([]);
const nextCursor = ref<string | null>(null);
const nextOffset = ref<number | null>(null);
const hasMore = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const errorMsg = ref('');
const sortBy = ref<'latest' | 'hot'>('latest');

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

function openLightbox(url: string | null | undefined) {
  if (!url) return;
  lightboxMounted.value = true;
  lightboxSrc.value = url;
}

const activeBlock = computed(() =>
  typeof route.query.block === 'string' ? route.query.block.trim() : ''
);
const searchQuery = computed(() =>
  typeof route.query.q === 'string' ? route.query.q.trim() : ''
);

const activeBlockInfo = computed(() =>
  site.blocks.find((b) => b.slug === activeBlock.value) || null
);

const displayItems = computed(() => {
  if (!searchQuery.value || sortBy.value !== 'hot') return items.value;
  return [...items.value].sort((a, b) => {
    const scoreA = (a.likeCount ?? 0) * 2 + (a.commentCount ?? 0);
    const scoreB = (b.likeCount ?? 0) * 2 + (b.commentCount ?? 0);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
});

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

// Sliding pill indicator for sort segmented control (最新 / 热门)
const sortListRef = ref<HTMLElement | null>(null);
const sortPill = ref({ left: 0, width: 0, ready: false, animated: false });

function updateSortPill() {
  const container = sortListRef.value;
  if (!container) {
    sortPill.value.ready = false;
    return;
  }
  const activeEl = container.querySelector<HTMLElement>('button[aria-selected="true"]');
  if (!activeEl) {
    sortPill.value.ready = false;
    return;
  }
  const wasReady = sortPill.value.ready;
  sortPill.value = {
    left: activeEl.offsetLeft,
    width: activeEl.offsetWidth,
    ready: true,
    animated: wasReady,
  };
  if (!wasReady && typeof requestAnimationFrame !== 'undefined') {
    requestAnimationFrame(() => {
      sortPill.value.animated = true;
    });
  }
}

// Sliding underline indicator for block filter bar
const blockListRef = ref<HTMLElement | null>(null);
const blockIndicator = ref({ left: 0, width: 0, ready: false, animated: false });

function updateBlockIndicator() {
  const container = blockListRef.value;
  if (!container) {
    blockIndicator.value.ready = false;
    return;
  }
  const activeEl = container.querySelector<HTMLElement>('button[data-active="true"]');
  if (!activeEl) {
    blockIndicator.value.ready = false;
    return;
  }
  const wasReady = blockIndicator.value.ready;
  blockIndicator.value = {
    left: activeEl.offsetLeft,
    width: activeEl.offsetWidth,
    ready: true,
    animated: wasReady,
  };
  if (!wasReady && typeof requestAnimationFrame !== 'undefined') {
    requestAnimationFrame(() => {
      blockIndicator.value.animated = true;
    });
  }
}

function onWindowResize() {
  updateSortPill();
  updateBlockIndicator();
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
    path: '/articles',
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
  for (const post of displayItems.value) {
    map.set(post.id, {
      titleHtml: highlightSearchHtml(post.title || '无标题', q),
      excerptHtml: post.content ? highlightSearchHtml(extractPlainExcerpt(post.content, 160), q) : '',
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

async function loadArticles(reset = true) {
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
    if (searchQuery.value) {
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
    } else if (sortBy.value === 'latest') {
      const res = await api.listPosts({
        block: activeBlock.value || undefined,
        offset: reset ? 0 : (nextOffset.value ?? items.value.length),
        limit: site.config.perPage || 20,
      });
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
        limit: site.config.perPage || 20,
        includePinned: 0,
      });
      if (seq !== loadSeq) return;
      const fetched = res.items || [];
      const nextItems = reset ? fetched : appendUniquePosts(items.value, fetched);
      const added = reset ? nextItems.length : nextItems.length - items.value.length;
      items.value = nextItems;
      nextCursor.value = res.nextCursor ?? null;
      hasMore.value = Boolean(res.hasMore && res.nextCursor && added > 0);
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

let wasAuthInitialized = auth.initialized;

watch(
  () => [activeBlock.value, searchQuery.value, sortBy.value, auth.isLoggedIn] as const,
  (next, prev) => {
    const initializedBefore = wasAuthInitialized;
    wasAuthInitialized = auth.initialized;
    if (prev) {
      const onlyAuthChanged =
        next[0] === prev[0] && next[1] === prev[1] && next[2] === prev[2] && next[3] !== prev[3];
      if (onlyAuthChanged && !initializedBefore) {
        return;
      }
      if (next[1] && next[0] === prev[0] && next[1] === prev[1] && next[3] === prev[3]) {
        return;
      }
    }
    void loadArticles(true);
  },
  { immediate: true }
);

watch(
  sortBy,
  () => {
    void nextTick(() => updateSortPill());
  },
  { immediate: true }
);

watch(
  () => [activeBlock.value, site.blocks.length],
  () => {
    void nextTick(() => updateBlockIndicator());
  },
  { immediate: true }
);

onMounted(() => {
  void nextTick(() => {
    updateSortPill();
    updateBlockIndicator();
  });
  window.addEventListener('resize', onWindowResize, { passive: true });
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && hasMore.value && !loading.value && !loadingMore.value) {
          void loadArticles(false);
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
  <div class="max-w-[920px] mx-auto flex flex-col gap-5">
    <!-- Page Header -->
    <div class="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3 px-1">
      <div class="min-w-0">
        <h1 class="text-[1.25rem] sm:text-[1.375rem] font-semibold tracking-[-0.02em] text-[var(--ds-color-text)] leading-tight">
          {{ activeBlockInfo ? activeBlockInfo.name : '文章' }}
        </h1>
        <p v-if="activeBlockInfo?.description" class="mt-1 text-[0.875rem] text-[var(--ds-color-text-3)]">
          {{ activeBlockInfo.description }}
        </p>
      </div>

      <div class="flex items-center justify-between sm:justify-end gap-2.5">
        <div
          ref="sortListRef"
          class="relative inline-flex items-center p-0.5 rounded-[9px]"
          style="background: var(--ds-color-surface-sink)"
          role="tablist"
          aria-label="排序方式"
          @keydown.left.prevent="sortBy = 'latest'"
          @keydown.right.prevent="sortBy = 'hot'"
        >
          <span
            aria-hidden="true"
            class="pointer-events-none absolute top-0.5 bottom-0.5 left-0 rounded-[7px] will-change-transform"
            :style="{
              background: 'var(--ds-color-surface)',
              boxShadow: '0 1px 2px rgba(0, 0, 0, 0.08)',
              width: `${sortPill.width}px`,
              transform: `translate3d(${sortPill.left}px, 0, 0)`,
              opacity: sortPill.ready ? 1 : 0,
              transition: sortPill.animated
                ? 'transform 240ms var(--ds-ease), width 240ms var(--ds-ease), opacity 150ms var(--ds-ease)'
                : 'none',
            }"
          />
          <button
            type="button"
            role="tab"
            :aria-selected="sortBy === 'latest'"
            class="relative z-10 h-7 px-3 rounded-[7px] text-[0.8125rem] border-0 bg-transparent cursor-pointer transition-colors duration-200"
            :class="sortBy === 'latest' ? 'font-medium text-[var(--ds-color-text)]' : 'font-normal text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-text)]'"
            @click="sortBy = 'latest'"
          >
            最新
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="sortBy === 'hot'"
            class="relative z-10 h-7 px-3 rounded-[7px] text-[0.8125rem] border-0 bg-transparent cursor-pointer transition-colors duration-200"
            :class="sortBy === 'hot' ? 'font-medium text-[var(--ds-color-text)]' : 'font-normal text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-text)]'"
            @click="sortBy = 'hot'"
          >
            热门
          </button>
        </div>

        <RouterLink to="/compose" class="ds-btn ds-btn--primary ds-btn--sm no-underline !hidden sm:!inline-flex">
          <IconSvg name="pen" :size="14" />
          <span>写文章</span>
        </RouterLink>
      </div>
    </div>

    <!-- Main Articles Card -->
    <section class="ds-card overflow-hidden">
      <!-- Block Filter Bar -->
      <div class="px-4 sm:px-6 border-b border-[var(--ds-color-border)] flex items-center justify-between gap-3 flex-wrap">
        <div ref="blockListRef" class="relative flex items-center gap-5 overflow-x-auto no-scrollbar -mb-px max-w-full">
          <button
            type="button"
            :data-active="!activeBlock ? 'true' : 'false'"
            :aria-pressed="!activeBlock"
            class="relative py-3.5 px-0.5 text-[0.875rem] border-0 bg-transparent cursor-pointer whitespace-nowrap transition-all duration-200"
            :class="!activeBlock ? 'font-semibold text-[var(--ds-color-text)]' : 'font-normal text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-text)]'"
            @click="selectBlock('')"
          >
            全部
          </button>
          <button
            v-for="b in site.blocks"
            :key="b.id"
            type="button"
            :data-active="activeBlock === b.slug ? 'true' : 'false'"
            :aria-pressed="activeBlock === b.slug"
            class="relative py-3.5 px-0.5 text-[0.875rem] border-0 bg-transparent cursor-pointer whitespace-nowrap inline-flex items-center gap-1 transition-all duration-200"
            :class="activeBlock === b.slug ? 'font-semibold text-[var(--ds-color-text)]' : 'font-normal text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-text)]'"
            @click="selectBlock(b.slug)"
          >
            <IconSvg v-if="b.isPrivate" name="lock" :size="12" />
            <span>{{ b.name }}</span>
          </button>
          <span
            aria-hidden="true"
            class="pointer-events-none absolute left-0 bottom-0 h-[2px] rounded-full will-change-transform"
            :style="{
              background: 'var(--ds-color-text)',
              width: `${blockIndicator.width}px`,
              transform: `translate3d(${blockIndicator.left}px, 0, 0)`,
              opacity: blockIndicator.ready ? 1 : 0,
              transition: blockIndicator.animated
                ? 'transform 260ms var(--ds-ease), width 260ms var(--ds-ease), opacity 150ms var(--ds-ease)'
                : 'none',
            }"
          />
        </div>

        <Transition name="ds-pop">
          <div v-if="searchQuery" class="flex items-center gap-2 py-2">
            <div
              class="inline-flex items-center gap-1 pl-3 pr-1 h-8 rounded-full text-[0.75rem]"
              style="background: var(--ds-color-surface-soft); border: 1px solid var(--ds-color-border)"
            >
              <span>“{{ searchQuery }}” · {{ displayItems.length }} 篇</span>
              <button
                type="button"
                class="w-8 h-8 rounded-full inline-flex items-center justify-center border-0 bg-transparent p-0 text-[var(--ds-color-text-3)] hover:text-[var(--ds-color-text)] cursor-pointer transition-colors"
                aria-label="清除搜索"
                @click="clearSearch"
              >
                <IconSvg name="x" :size="12" />
              </button>
            </div>
          </div>
        </Transition>
      </div>

      <!-- Error / Loading / Empty / List -->
      <Transition name="ds-fade" mode="out-in">
        <div v-if="errorMsg" key="error" class="p-10 text-center flex flex-col items-center gap-3">
          <p class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ errorMsg }}</p>
          <button type="button" class="ds-btn ds-btn--sm" @click="loadArticles(true)">
            <IconSvg name="refresh" :size="14" /> 重试
          </button>
        </div>

        <div v-else-if="loading" key="loading" class="px-4 sm:px-6 py-2">
          <div v-for="i in 5" :key="i" class="py-5 animate-pulse flex flex-col gap-2.5 border-b border-[var(--ds-color-border)] last:border-b-0">
            <div class="h-4.5 w-2/5 rounded" style="background: var(--ds-color-surface-sink)" />
            <div class="h-3.5 w-4/5 rounded" style="background: var(--ds-color-surface-soft)" />
            <div class="h-3 w-1/4 rounded" style="background: var(--ds-color-surface-soft)" />
          </div>
        </div>

        <div v-else-if="!displayItems.length" key="empty" class="p-12 text-center flex flex-col items-center gap-3">
          <p class="text-[0.9375rem] text-[var(--ds-color-text-3)]">
            {{ searchQuery ? '没有找到匹配的文章' : '暂无文章' }}
          </p>
          <RouterLink v-if="!searchQuery" to="/compose" class="ds-btn ds-btn--primary ds-btn--sm no-underline">
            发布第一篇
          </RouterLink>
        </div>

        <!-- Editorial Article Rows -->
        <TransitionGroup v-else key="list" name="ds-list" tag="div" class="relative">
        <article
          v-for="(post, idx) in displayItems"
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
            idx === 0,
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
            <div class="flex items-baseline gap-2 flex-wrap">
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

            <p
              v-if="post.content"
              class="mt-1.5 text-[0.9375rem] leading-[1.6] text-[var(--ds-color-text-2)] line-clamp-2 break-words max-w-[68ch]"
              v-html="renderedRowMap.get(post.id)?.excerptHtml || ''"
            />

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
                <span v-if="!post.isAnonymous && post.authorLevel" class="hidden sm:inline text-[0.75rem] opacity-75 tabular-nums">
                  Lv{{ post.authorLevel }}
                </span>
                <CustomTitleBadges
                  v-if="!post.isAnonymous"
                  :titles="post.authorCustomTitles"
                  size="sm"
                />
                <span v-if="renderedRowMap.get(post.id)?.specialTitle" class="ds-badge ds-badge--accent !h-[18px] !text-[0.6875rem]">
                  {{ renderedRowMap.get(post.id)?.specialTitle }}
                </span>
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
                    <IconSvg :key="post.liked ? 'liked' : 'unliked'" :name="post.liked ? 'heart-filled' : 'heart'" :size="14" />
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
                    <IconSvg :key="post.bookmarked ? 'saved' : 'unsaved'" :name="post.bookmarked ? 'bookmark-filled' : 'bookmark'" :size="14" />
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

      <!-- Pagination Footer -->
      <Transition name="ds-fade">
        <div
          v-if="displayItems.length"
          ref="loadSentinel"
          class="px-4 sm:px-5 py-4 flex justify-center"
        >
          <Transition name="ds-fade" mode="out-in">
            <button
              v-if="hasMore"
              key="articles-more"
              type="button"
              class="ds-btn ds-btn--sm"
              :disabled="loadingMore"
              @click="loadArticles(false)"
            >
              {{ loadingMore ? '加载中…' : '加载更多' }}
            </button>
            <span v-else key="articles-end" class="text-[0.8125rem] text-[var(--ds-color-muted)]">· 已显示全部 ·</span>
          </Transition>
        </div>
      </Transition>
    </section>

    <ReportModal
      v-if="reportMounted"
      :open="reportOpen"
      target-type="post"
      :target-id="reportTargetId"
      @close="reportOpen = false"
      @submitted="loadArticles(true)"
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
