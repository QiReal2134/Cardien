<script lang="ts">
// Keep only position metadata, not personal article content, across a detail visit.
type ReadingPosition = {
  path: string; position: number; uid: string | null; id: string; offset: number; count: number;
};
let readingPosition: ReadingPosition | null = null;

function takeReadingPosition(): ReadingPosition | null {
  const saved = readingPosition;
  readingPosition = null;
  return saved;
}
</script>

<script setup lang="ts">
import { usePageEnd } from '@web/composables/usePageEnd';
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { onBeforeRouteLeave, RouterLink, useRoute, useRouter } from 'vue-router';
import { api, ApiError, type PostItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import FeedTabs from '@web/components/FeedTabs.vue';
import PostListRow from '@web/components/PostListRow.vue';
import IconSvg from '@web/components/IconSvg.vue';

const ReportModal = defineAsyncComponent(() => import('@web/components/ReportModal.vue'));
const ImageLightbox = defineAsyncComponent(() => import('@web/components/ImageLightbox.vue'));
const UserProfileModal = defineAsyncComponent(() => import('@web/components/UserProfileModal.vue'));

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const site = useSiteStore();
const recommendEnabled = computed(() => site.bootstrapped && site.isPluginEnabled('recommend'));
const pollsEnabled = computed(() => site.isPluginEnabled('polls'));

const items = ref<PostItem[]>([]);
const nextCursor = ref<string | null>(null);
const nextOffset = ref<number | null>(null);
const hasMore = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const errorMsg = ref('');
const sortBy = computed<'latest' | 'hot'>(() => recommendEnabled.value && route.query.sort === 'hot' ? 'hot' : 'latest');
function selectSort(value: 'latest' | 'hot') {
  const query = { ...route.query };
  if (value === 'latest') delete query.sort;
  else query.sort = value;
  void router.replace({ path: route.path, query });
}
function moveSort() {
  if (!recommendEnabled.value) return;
  const next = sortBy.value === 'latest' ? 'hot' : 'latest';
  selectSort(next);
  sortListRef.value?.querySelectorAll('button')[next === 'hot' ? 1 : 0]?.focus();
}

const listEl = ref<HTMLElement | null>(null);
const saved = takeReadingPosition();
let restore = saved?.path === route.fullPath &&
  saved.position === window.history.state?.position &&
  saved.uid === auth.currentUid ? saved : null;

onBeforeRouteLeave((to, from) => {
  if (to.name !== 'post-detail' || !listEl.value) return;
  const rows = Array.from(listEl.value.querySelectorAll<HTMLElement>('[data-article]'));
  const row = rows.find(el => el.dataset.article === String(to.params.id))
    ?? rows.find(el => el.getBoundingClientRect().bottom > 56);
  if (!row?.dataset.article) return;
  readingPosition = {
    path: from.fullPath, position: window.history.state?.position, uid: auth.currentUid,
    id: row.dataset.article, offset: row.getBoundingClientRect().top, count: items.value.length,
  };
});

let alignFrame = 0;
function cancelRestore() {
  restore = null;
  if (alignFrame) cancelAnimationFrame(alignFrame);
  alignFrame = 0;
}
const interruptEvents = ['pointerdown', 'wheel', 'keydown', 'touchstart'] as const;

function restoreReadingPosition() {
  const target = restore;
  if (!target || !listEl.value || loading.value || loadingMore.value) return;
  const row = Array.from(listEl.value.querySelectorAll<HTMLElement>('[data-article]'))
    .find(el => el.dataset.article === target.id);
  if (!row && hasMore.value && !moreError.value && items.value.length < target.count) {
    void loadArticles(false);
    return;
  }
  restore = null;
  if (!row) return;
  // A later page can shift several times as content-visibility measures earlier
  // rows and the list transition finishes. Never fight an intentional scroll.
  const deadline = performance.now() + 450;
  const align = () => {
    alignFrame = 0;
    if (!row.isConnected || route.fullPath !== target.path) return;
    const delta = row.getBoundingClientRect().top - target.offset;
    if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: 'instant' });
    if (performance.now() < deadline) alignFrame = requestAnimationFrame(align);
  };
  align();
}
watch([listEl, loading, loadingMore], restoreReadingPosition, { flush: 'post' });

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


const { loadSentinel, moreError } = usePageEnd(() => void loadArticles(false));
let loadSeq = 0;
const likeInFlight = new Set<string>();
const bookmarkInFlight = new Set<string>();

function appendUniquePosts(existing: PostItem[], incoming: PostItem[]): PostItem[] {
  const seen = new Set(existing.map((p) => p.id));
  const unique = incoming.filter((p) => !seen.has(p.id));
  return [...existing, ...unique];
}

const sortListRef = ref<HTMLElement | null>(null);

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
  const left = activeEl.offsetLeft;
  const right = left + activeEl.offsetWidth;
  if (left < container.scrollLeft) container.scrollLeft = left;
  else if (right > container.scrollLeft + container.clientWidth) container.scrollLeft = right - container.clientWidth;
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
  updateBlockIndicator();
}

function selectBlock(slug: string) {
  router.push({
    path: '/articles',
    query: {
      ...(sortBy.value === 'hot' ? { sort: 'hot' } : {}),
      ...(slug ? { block: slug } : {}),
      ...(searchQuery.value ? { q: searchQuery.value } : {}),
    },
  });
}

const blockSlugByName = computed(() => {
  const map = new Map<string, string>();
  for (const b of site.blocks) {
    map.set(b.name, b.slug);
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

async function loadArticles(reset = true) {
  if (!reset && (loading.value || loadingMore.value || !hasMore.value)) return;
  moreError.value = '';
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
        sort: sortBy.value,
        block: activeBlock.value || undefined,
        offset: reset ? 0 : (nextOffset.value ?? 0),
        limit: 30,
      });
      if (seq !== loadSeq) return;
      const fetched = res.items || res.posts || [];
      items.value = reset ? fetched : appendUniquePosts(items.value, fetched);
      hasMore.value = Boolean(fetched.length && res.hasMore && res.nextOffset != null &&
        res.nextOffset > (nextOffset.value ?? 0));
      nextCursor.value = null;
      nextOffset.value = res.nextOffset;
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

watch(pollsEnabled, enabled => { if (enabled && route.path === '/articles') void loadArticles(true); });

let wasAuthInitialized = auth.initialized;

watch(
  () => [activeBlock.value, searchQuery.value, sortBy.value, auth.isLoggedIn] as const,
  (next, prev) => {
    if (route.path !== '/articles') return;
    const initializedBefore = wasAuthInitialized;
    wasAuthInitialized = auth.initialized;
    if (prev) {
      const onlyAuthChanged =
        next[0] === prev[0] && next[1] === prev[1] && next[2] === prev[2] && next[3] !== prev[3];
      if (onlyAuthChanged && !initializedBefore) {
        return;
      }
      cancelRestore();
    }
    void loadArticles(true);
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
    updateBlockIndicator();
  });
  window.addEventListener('resize', onWindowResize, { passive: true });
  if (restore) {
    for (const event of interruptEvents) window.addEventListener(event, cancelRestore, { passive: true });
  }
});

onUnmounted(() => {
  cancelRestore();
  for (const event of interruptEvents) window.removeEventListener(event, cancelRestore);
  window.removeEventListener('resize', onWindowResize);
});
</script>

<template>
  <div class="min-w-0">
    <section class="ds-mobile-flat">
      <div v-if="recommendEnabled && !activeBlock && !searchQuery" class="reading-list-bar">
        <h1 class="sr-only">全部帖子</h1>
        <FeedTabs :hot="sortBy === 'hot'" />
      </div>
      <div v-else class="flex items-start justify-between gap-3 mx-4 md:mx-0 pt-4 pb-2 lg:pb-4 lg:border-b lg:border-[var(--ds-color-border)]">
        <div class="min-w-0">
          <h1 class="text-[1.125rem] font-semibold [overflow-wrap:anywhere]">
            {{ activeBlockInfo?.name || (searchQuery ? '搜索结果' : '全部帖子') }}
          </h1>
          <p v-if="activeBlockInfo?.description" class="mt-1 text-sm text-[var(--ds-color-text-3)] [overflow-wrap:anywhere]">
            {{ activeBlockInfo.description }}
          </p>
        </div>

        <div
          ref="sortListRef"
          class="inline-flex items-center gap-1 shrink-0 -my-2 -mr-2"
          role="tablist"
          aria-label="排序方式"
          @keydown.left.prevent="moveSort"
          @keydown.right.prevent="moveSort"
        >
          <button
            type="button"
            role="tab"
            :aria-selected="sortBy === 'latest'"
            class="text-sm min-h-11 min-w-11 px-2 cursor-pointer transition-colors"
            :class="sortBy === 'latest' ? 'font-semibold text-[var(--ds-color-text)]' : 'text-[var(--ds-color-muted)] hover:text-[var(--ds-color-text)]'"
            :tabindex="sortBy === 'latest' ? 0 : -1"
            @click="selectSort('latest')"
          >
            最新
          </button>
          <button
            v-if="recommendEnabled"
            type="button"
            role="tab"
            :aria-selected="sortBy === 'hot'"
            class="text-sm min-h-11 min-w-11 px-2 cursor-pointer transition-colors"
            :class="sortBy === 'hot' ? 'font-semibold text-[var(--ds-color-text)]' : 'text-[var(--ds-color-muted)] hover:text-[var(--ds-color-text)]'"
            :tabindex="sortBy === 'hot' ? 0 : -1"
            @click="selectSort('hot')"
          >
            热门
          </button>
        </div>
      </div>

      <!-- Wide screens use CommunityLayout for board selection. -->
      <div class="lg:hidden px-4 md:px-0 border-b border-[var(--ds-color-border)]">
        <div ref="blockListRef" class="relative flex items-center gap-5 overflow-x-auto no-scrollbar max-w-full">
          <button
            type="button"
            :data-active="!activeBlock ? 'true' : 'false'"
            :aria-pressed="!activeBlock"
            class="relative min-h-11 text-[0.9375rem] border-0 bg-transparent cursor-pointer whitespace-nowrap transition-colors"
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
            class="relative min-h-11 text-[0.9375rem] border-0 bg-transparent cursor-pointer whitespace-nowrap inline-flex items-center gap-1 transition-colors"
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
              background: 'var(--ds-color-indicator)',
              width: `${blockIndicator.width}px`,
              transform: `translate3d(${blockIndicator.left}px, 0, 0)`,
              opacity: blockIndicator.ready ? 1 : 0,
              transition: blockIndicator.animated
                ? 'transform 260ms var(--ds-ease), width 260ms var(--ds-ease), opacity 150ms var(--ds-ease)'
                : 'none',
            }"
          />
        </div>
      </div>

      <!-- Error / Loading / Empty / List -->
      <Transition name="ds-fade" mode="out-in">
        <div v-if="errorMsg" key="error" class="p-10 text-center flex flex-col items-center gap-3">
          <p class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ errorMsg }}</p>
          <button type="button" class="ds-btn ds-btn--sm" @click="loadArticles(true)">
            <IconSvg name="refresh" :size="14" /> 重试
          </button>
        </div>

        <div v-else-if="loading" key="loading" class="px-4 md:px-0 py-2">
          <div v-for="i in 5" :key="i" class="py-5 animate-pulse flex flex-col gap-2.5 border-b border-[var(--ds-color-border)] last:border-b-0">
            <div class="h-4.5 w-2/5 rounded" style="background: var(--ds-color-surface-sink)" />
            <div class="h-3.5 w-4/5 rounded" style="background: var(--ds-color-surface-soft)" />
            <div class="h-3 w-1/4 rounded" style="background: var(--ds-color-surface-soft)" />
          </div>
        </div>

        <div v-else-if="!items.length" key="empty" class="p-12 text-center flex flex-col items-center gap-3">
          <p class="text-[0.9375rem] text-[var(--ds-color-text-3)]">
            {{ searchQuery ? '未找到帖子' : '暂无帖子' }}
          </p>
          <RouterLink v-if="!searchQuery" to="/compose" class="ds-btn ds-btn--primary ds-btn--sm no-underline">
            发布第一篇
          </RouterLink>
        </div>

        <div v-else ref="listEl" key="list">
          <TransitionGroup name="ds-list" tag="div" class="relative">
            <PostListRow
              v-for="post in items"
              :key="post.id"
              :post="post"
              :show-poll="pollsEnabled"
              :query="searchQuery"
              @author="openUserProfile"
              @preview="openLightbox"
              @block="selectBlock(post.blockSlug || blockSlugByName.get(post.blockName || '') || '')"
              @like="onLike(post)"
              @bookmark="onBookmark(post)"
              @report="openReport(post.id)"
            />
          </TransitionGroup>

          <!-- Pagination Footer -->
          <Transition name="ds-fade">
            <div
              v-if="items.length"
              ref="loadSentinel"
              class="mx-4 md:mx-0 py-5 border-t border-[var(--ds-color-border)] flex justify-center"
            >
              <span v-if="moreError" role="alert" class="self-center text-sm text-[var(--ds-color-danger)] mr-3">{{ moreError }}</span>
              <Transition name="ds-fade" mode="out-in">
                <button
                  v-if="hasMore"
                  key="articles-more"
                  type="button"
                  class="ds-btn ds-btn--sm"
                  :disabled="loadingMore"
                  @click="loadArticles(false)"
                >
                  {{ loadingMore ? '加载中…' : moreError ? '重试' : '加载更多' }}
                </button>
                <span v-else key="articles-end" class="text-[0.8125rem] text-[var(--ds-color-muted)]">已显示全部</span>
              </Transition>
            </div>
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
